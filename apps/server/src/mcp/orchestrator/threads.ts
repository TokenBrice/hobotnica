import {
  CommandId,
  MessageId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitResult,
  type ThreadId,
  isDelegatedAppThread,
  orchestratorMcpQueueSendNext,
} from "@hobotnica/contracts";
import { resolveHobotnicaMcpToolId } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { derive } from "@hobotnica/provider-core/server/IdAllocator";
import {
  delegatedTaskReportRuns,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
} from "@hobotnica/provider-core/server/subagentProjection";
import { checkDelegatedStopModes } from "../../orchestration-v2/DispatchModeLimit.ts";
import { runOutcome } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ThreadWatchReactor from "../../orchestration-v2/ThreadWatchReactor.ts";
import type * as ThreadWatchStore from "../../orchestration-v2/ThreadWatchStore.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import { type McpThreadInvocationScope, threadLinkFor } from "../McpInvocationContext.ts";
import {
  assertSendableThread,
  assertTargetWithinLimits,
  callerTargetRequired,
  hasFullAccess,
  isSiblingWaveNotice,
  isUnsendableThreadError,
  loadFencedShell,
  type SiblingSeats,
  unsendableThreadFailure,
} from "../threadAccess.ts";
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
  LIVE_LISTED_THREAD_STATUSES,
  MAX_THREAD_ITEM_CHARS,
  isNewestThreadPage,
  jsonBytes,
  listItemFromShell,
  listedThreadStatus,
  threadDetail,
  threadListRowFor,
  threadListRowsWithinBudget,
  threadReadPageFor,
  threadRun,
  threadRunLimitFor,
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

type ThreadWatches = ThreadWatchStore.ThreadWatchStore["Service"];

/** The store for a call that watches its run, or undefined for one that does not. */
export const requestedWatchStore = Effect.fn("mcp.requestedWatchStore")(function* (
  input: { readonly watch?: boolean | undefined; readonly wakeGroup?: string | undefined },
  {
    threadWatches,
    fromThread,
    byDefault,
  }: {
    readonly threadWatches: ThreadWatches | undefined;
    readonly fromThread: boolean;
    /** Whether a thread's call watches when it says nothing about it. */
    readonly byDefault: boolean;
  },
) {
  if (input.watch === false && input.wakeGroup !== undefined)
    return yield* failure("invalid_request", "wakeGroup requires watch: true.");
  if (!(input.watch ?? (input.wakeGroup !== undefined || (fromThread && byDefault))))
    return undefined;
  if (!fromThread)
    return yield* failure(
      "invalid_request",
      "Async thread watches require a Hobotnica thread caller.",
    );
  return (
    threadWatches ??
    (yield* failure("orchestration_error", "Thread watches are unavailable on this server."))
  );
});

/** Runs after the message was accepted, so an unsaved watch is reported and never fails the call. */
export const watchRun = Effect.fn("mcp.watchRun")(function* (
  threadWatches: ThreadWatches,
  watch: Omit<ThreadWatchStore.CreateThreadWatchInput, "notifyOnBlocked" | "createdAt">,
  threadWatchReactor?: ThreadWatchReactor.ThreadWatchReactor["Service"],
) {
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return yield* threadWatches.create({ ...watch, notifyOnBlocked: true, createdAt }).pipe(
    // A fast run can settle or block before its watch row lands; check it right away.
    Effect.tap((row) =>
      row.state === "active" && threadWatchReactor !== undefined
        ? threadWatchReactor.evaluateWatch(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Evaluating a newly created thread watch failed", {
                watchId: row.watchId,
                cause,
              }),
            ),
          )
        : Effect.void,
    ),
    // `row` predates the evaluation: a wake that just queued still runs after the caller's turn.
    // A replayed call gets its first watch back, which may have ended since.
    Effect.map(({ state }) =>
      state === "active"
        ? { watching: true, next: ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT }
        : {
            watching: false,
            next: "This run's watch already ended. Its wake was sent and may still be queued; no other will follow.",
          },
    ),
    Effect.catch((error) =>
      Effect.logWarning("Failed to save a thread watch", { watchId: watch.watchId, error }).pipe(
        Effect.as({
          watching: false,
          next: "The message was accepted, but its watch could not be saved, so nothing will wake this thread. Do not send it again. Follow it with `hobotnica_thread_wait`.",
        }),
      ),
    ),
  );
});

type ThreadReads = ThreadManagementService.ThreadManagementService["Service"];
type SearchThread = ThreadReads["searchThread"];
type SearchInput = Parameters<SearchThread>[0];
type TimelinePageOptions = Parameters<ThreadReads["getTimelinePage"]>[1];
type TimelinePage = Effect.Success<ReturnType<ThreadReads["getTimelinePage"]>>;

/** `find` navigation holds at most this many entries, so a search page does too. */
const FIND_PAGE_LIMIT = 17;

const effectiveDynamicToolName = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): string | null => {
  const direct = resolveHobotnicaMcpToolId(item.toolName);
  if (
    direct === "tool_call" &&
    typeof item.input === "object" &&
    item.input !== null &&
    "name" in item.input &&
    typeof item.input.name === "string"
  ) {
    return resolveHobotnicaMcpToolId(item.input.name);
  }
  return direct;
};

const outputWaveId = (output: unknown): string | undefined => {
  if (output == null) return undefined;
  if (typeof output === "object" && !Array.isArray(output)) {
    const waveId = (output as Record<string, unknown>).waveId;
    if (typeof waveId === "string" && waveId.length > 0) return waveId;
    const structured = (output as Record<string, unknown>).structuredContent;
    if (
      typeof structured === "object" &&
      structured !== null &&
      typeof (structured as Record<string, unknown>).waveId === "string"
    ) {
      return (structured as Record<string, unknown>).waveId as string;
    }
  }
  if (typeof output === "string") {
    try {
      const parsed: unknown = JSON.parse(output);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as Record<string, unknown>).waveId === "string"
      ) {
        return (parsed as Record<string, unknown>).waveId as string;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const namesSiblingWork = ({ taskIds, threadIds, waveIds }: SiblingSeats, text: string) =>
  [...waveIds, ...taskIds, ...threadIds].some((id) => text.includes(id));

/**
 * The dispatcher's timeline copies its seats' briefs and results into task rows, wave notices, and
 * the tool calls that name them.
 */
const holdsSiblingWork = (siblings: SiblingSeats, item: OrchestrationV2TurnItem) => {
  switch (item.type) {
    case "subagent":
      return (
        siblings.taskIds.has(item.subagentId) ||
        (item.childThreadId !== null && siblings.threadIds.has(item.childThreadId))
      );
    case "user_message":
      return isSiblingWaveNotice(siblings, item.messageId);
    case "notification":
      return (
        item.source.kind === "delegated_task" &&
        (item.source.taskIds.some((id) => siblings.taskIds.has(id)) ||
          (item.source.childThreadId !== undefined &&
            siblings.threadIds.has(item.source.childThreadId)))
      );
    case "dynamic_tool": {
      if (namesSiblingWork(siblings, JSON.stringify([item.input, item.output]))) return true;
      if (!siblings.exist) return false;
      const tool = effectiveDynamicToolName(item);
      if (tool === "delegate_wave") {
        // In-flight, failed, or output-stripped wave calls hold sibling briefs in input.tasks.
        const waveId = outputWaveId(item.output);
        return waveId === undefined || siblings.waveIds.has(waveId);
      }
      if (tool === "task_status" || tool === "task_cancel") {
        return item.output == null;
      }
      return false;
    }
    default:
      return false;
  }
};

type Notice = Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>;

const noticeThreadIds = ({ source }: Notice): ReadonlyArray<ThreadId> => {
  switch (source.kind) {
    case "thread_watch":
      return [source.targetThreadId, ...(source.targetThreadIds ?? [])];
    case "delegated_task":
    case "subagent":
      return source.childThreadId === undefined ? [] : [source.childThreadId];
    default:
      return [];
  }
};

/**
 * The wake messages behind a page's notifications, whose rows keep only a summary. They are found
 * through the notice's run; one without a run would need a scan of the thread, so it has none.
 */
const loadNoticeTexts = Effect.fnUntraced(function* (
  threadManagement: ThreadReads,
  rows: TimelinePage["items"],
  /** Set when the reader may not see these seats' work. */
  hidden: SiblingSeats | undefined,
) {
  const texts = new Map<OrchestrationV2TurnItem, string>();
  const notices = rows.flatMap(({ item, sourceThreadId }) =>
    item.type === "notification" && item.detail === undefined && item.runId !== null
      ? [{ item, runId: item.runId, sourceThreadId }]
      : [],
  );
  for (const threadId of new Set(notices.map((notice) => notice.sourceThreadId))) {
    const threadNotices = notices.filter((notice) => notice.sourceThreadId === threadId);
    const { messages } = yield* threadManagement
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
        messageRunIds: [...new Set(threadNotices.map(({ runId }) => runId))],
      })
      .pipe(Effect.mapError(threadManagementFailure));
    const messagesByItemId = new Map(
      messages.map((message) => [derive.userTurnItem({ messageId: message.id }), message]),
    );
    for (const { item } of threadNotices) {
      const message = messagesByItemId.get(item.id);
      if (message === undefined) continue;
      // A wake group's notice names no task, and a watch can follow a sibling's fork.
      if (
        hidden !== undefined &&
        (isSiblingWaveNotice(hidden, message.id) ||
          namesSiblingWork(hidden, message.text) ||
          (yield* Effect.filter(noticeThreadIds(item), hidden.isSiblingThreadId)).length > 0)
      )
        continue;
      texts.set(item, message.text);
    }
  }
  return texts;
});

const withoutSiblingWork = (
  { threadIds }: SiblingSeats,
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell =>
  threadIds.size === 0 || shell.pendingBackgroundTasks === undefined
    ? shell
    : {
        ...shell,
        pendingBackgroundTasks: shell.pendingBackgroundTasks.filter(
          (task) =>
            task.kind !== "subagent" ||
            task.childThreadId === undefined ||
            !threadIds.has(task.childThreadId),
        ),
      };

/** Reads on past hidden rows, so a page is full and says rightly whether more follows. */
const pageWithoutSiblings = Effect.fnUntraced(function* <E, R>(
  readPage: (options: TimelinePageOptions) => Effect.Effect<TimelinePage, E, R>,
  siblings: SiblingSeats,
  options: TimelinePageOptions,
) {
  const backwards = options.beforePosition !== undefined;
  const first = yield* readPage(options);
  const visible = first.items.filter(({ item }) => !holdsSiblingWork(siblings, item));
  let page = first;
  while (
    options.itemId === undefined &&
    visible.length <= options.limit &&
    (backwards ? page.hasEarlier : page.hasMore)
  ) {
    const edge = page.items.at(backwards ? 0 : -1);
    if (edge === undefined) break;
    page = yield* readPage({
      ...options,
      ...(backwards ? { beforePosition: edge.position } : { afterPosition: edge.position }),
    });
    const more = page.items.filter(({ item }) => !holdsSiblingWork(siblings, item));
    if (backwards) visible.unshift(...more);
    else visible.push(...more);
  }
  const over = visible.length > options.limit;
  return {
    ...first,
    items: backwards
      ? visible.slice(Math.max(0, visible.length - options.limit))
      : visible.slice(0, options.limit),
    ...(options.itemId !== undefined ? {} : backwards ? { hasEarlier: over } : { hasMore: over }),
  };
});

/** Counts again without the hidden messages: the totals alone would tell whether one matches. */
const searchWithoutSiblings = Effect.fnUntraced(function* (
  searchThread: SearchThread,
  siblings: SiblingSeats,
  input: SearchInput & { readonly page: NonNullable<SearchInput["page"]> },
) {
  const { itemId, afterPosition = -1, beforePosition, limit } = input.page;
  const matches: Array<{
    readonly item: NonNullable<Effect.Success<ReturnType<SearchThread>>["page"]>["items"][number];
    readonly entry: NonNullable<Effect.Success<ReturnType<SearchThread>>["navigation"]>[number];
  }> = [];
  let totalMatches = 0;
  let scanned: number | undefined;
  let more: boolean;
  let result: Effect.Success<ReturnType<SearchThread>>;
  do {
    result = yield* searchThread({
      ...input,
      page: {
        ...input.page,
        limit: FIND_PAGE_LIMIT,
        afterPosition: scanned,
        beforePosition: undefined,
      },
    });
    for (const [index, item] of (result.page?.items ?? []).entries()) {
      scanned = item.position;
      const entry = result.navigation?.[index];
      if (entry === undefined || isSiblingWaveNotice(siblings, item.messageId)) continue;
      matches.push({ item, entry: { ...entry, startIndex: totalMatches } });
      totalMatches += entry.count;
    }
    more = itemId === undefined && result.page?.hasMore === true && result.page.items.length > 0;
  } while (more);
  const inRange =
    itemId !== undefined
      ? matches
      : matches.filter(
          ({ item }) =>
            item.position > afterPosition &&
            item.position < (beforePosition ?? Number.POSITIVE_INFINITY),
        );
  const size = Math.min(limit, FIND_PAGE_LIMIT);
  const shown =
    beforePosition === undefined
      ? inRange.slice(0, size)
      : inRange.slice(Math.max(0, inRange.length - size));
  const first = shown[0];
  return {
    ...result,
    totalMatches,
    activeIndex: first?.entry.startIndex ?? 0,
    match:
      first === undefined
        ? null
        : { entryId: first.entry.entryId, runId: first.entry.runId, occurrence: 0 },
    navigation: shown.map(({ entry }) => entry),
    page: {
      items: shown.map(({ item }) => item),
      hasEarlier: first !== undefined && first !== matches[0],
      hasMore: first !== undefined && shown.at(-1) !== matches.at(-1),
    },
  };
});

export const makeThreads = (
  {
    threadManagement,
    threadWatches,
    threadWatchReactor,
  }: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly threadWatches: ThreadWatches | undefined;
    readonly threadWatchReactor?: ThreadWatchReactor.ThreadWatchReactor["Service"] | undefined;
  },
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
    siblingSeats,
    targetNotFound,
  } = access;

  const { readTask } = taskResults;

  const updateThread: OrchestratorMcpServiceShape["updateThread"] = Effect.fn(
    "OrchestratorMcpService.updateThread",
  )(function* (scope, input) {
    yield* requireCapability(scope);
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* callerTargetRequired("threadId");

    const callerSiblings =
      scope.thread === undefined || scope.thread.threadId === threadId
        ? siblingSeats(undefined)
        : loadCaller(scope, []).pipe(Effect.flatMap(({ parent }) => siblingSeats(parent?.thread)));
    const { shell, siblings } = yield* loadFencedShell(
      threadManagement,
      callerSiblings,
      threadId,
      (error) =>
        failure(
          "orchestration_error",
          `Unable to locate thread ${threadId}: ${errorMessage(error)}`,
        ),
    );
    if (shell === null) {
      return yield* targetNotFound(scope, siblings, threadId, `Thread ${threadId} was not found.`);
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
    const siblings = yield* siblingSeats(parent?.thread);
    const candidates = (yield* Effect.filter(projectThreads, (thread) =>
      Effect.map(siblings.isSibling(thread), (sibling) => !sibling),
    ))
      .filter(
        (thread) =>
          input.settled === undefined || threadSettlement(thread).settled === input.settled,
      )
      .filter(
        (thread) =>
          titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains),
      )
      .filter(
        (thread) =>
          (input.chiefOfStaffOnly !== true || thread.chiefOfStaffScope !== undefined) &&
          (input.launchedByThreadId === undefined ||
            thread.launchedByThreadId === input.launchedByThreadId),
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
    // What `cursor` counts. A thread with no shell is in here and not in `page`.
    let counted: ReadonlyArray<{ readonly id: ThreadId }>;
    let total: number;
    if (statuses === null) {
      total = candidates.length;
      counted = candidates.slice(cursor, cursor + limit);
      page = yield* shellsOf(counted);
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
      counted = selected;
      page = selected.flatMap(({ id }) => shellsById.get(id) ?? []);
    }
    const currentThreadId = parent?.thread.id ?? null;
    const launchedCounts =
      page.length === 0
        ? undefined
        : yield* threadManagement
            .countActiveLaunchedByThreadIds(page.map(({ id }) => id))
            .pipe(Effect.mapError(listFailure));
    const watchCounts = new Map<ThreadId, number>();
    if (threadWatches !== undefined && page.length > 0) {
      const watches = yield* threadWatches.listActive().pipe(Effect.mapError(listFailure));
      for (const { watcherThreadId } of watches)
        watchCounts.set(watcherThreadId, (watchCounts.get(watcherThreadId) ?? 0) + 1);
    }
    const rows = page.map((shell) =>
      threadListRowFor(
        scope,
        projectId,
        listItemFromShell(scope, withoutSiblingWork(siblings, shell), {
          activeWatchCount: watchCounts.get(shell.id),
          activeLaunchedCount: launchedCounts?.get(shell.id),
        }),
      ),
    );
    const kept = threadListRowsWithinBudget({ projectId, currentThreadId, total }, rows);
    // A page cut short for size resumes at the first thread left out.
    const leftOut = page.at(kept);
    const resumeAt =
      leftOut === undefined
        ? cursor + limit
        : cursor + counted.findIndex(({ id }) => id === leftOut.id);
    return {
      projectId,
      currentThreadId,
      threads: rows.slice(0, kept),
      nextCursor: resumeAt < total ? resumeAt : null,
      total,
    } satisfies OrchestratorMcpThreadListResult;
  });

  const readThread: OrchestratorMcpServiceShape["readThread"] = Effect.fn(
    "OrchestratorMcpService.readThread",
  )(function* (scope, input) {
    const { parent, siblings, target, shell, threadId, runCount } = yield* loadReadableThread(
      scope,
      input.threadId,
      // The thread's status comes from its newest run, so one is loaded even when none is listed.
      threadRunLimitFor(scope, input.runLimit, true),
    );
    const pageFor = (read: OrchestratorMcpThreadReadResult) =>
      threadReadPageFor(scope, threadId, input, read);
    const hidesSiblings = siblings.exist && threadId !== parent?.thread.id;
    const view = input.view ?? "messages";
    const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
    const maxChars =
      input.maxCharsPerItem ??
      (input.itemId === undefined ? DEFAULT_THREAD_ITEM_MAX_CHARS : MAX_THREAD_ITEM_CHARS);
    const continuesText = (input.textOffset ?? 0) > 0;
    const headerFor = (totalItems: number) => {
      if (input.omitHeader) return {};
      const newestPage = isNewestThreadPage(input, totalItems);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        totalItems,
        withoutSiblingWork(siblings, shell),
        newestPage,
      );
      const recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, threadRunLimitFor(scope, input.runLimit, newestPage))
        .map((run) => threadRun(target, run));
      // The read that found the text's first part already returned the ledgers.
      if (continuesText) return { thread, recentRuns };
      const waveRunLedgers = Object.fromEntries(
        Object.entries(target.waveRunLedgers ?? {})
          .filter(([id]) => !hidesSiblings || !siblings.waveIds.has(id))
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
      const search = {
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
      } as const;
      const { page, ...find } = yield* (
        hidesSiblings
          ? searchWithoutSiblings(threadManagement.searchThread, siblings, search)
          : threadManagement.searchThread(search)
      ).pipe(Effect.mapError(threadManagementFailure));
      const header = headerFor(shell.visibleItemCount);
      const backwards = input.beforePosition !== undefined;
      const maxSearchPosition = (page?.items ?? []).reduce(
        (max, excerpt) => Math.max(max, excerpt.position),
        0,
      );
      const budgetSearchPosition = maxSearchPosition > 9999 ? maxSearchPosition : null;
      const { items, start } = timelineItemsWithinBudget(
        {
          ...header,
          find,
          nextPosition: budgetSearchPosition,
          hasMore: false,
          earlierPosition: budgetSearchPosition,
        },
        (page?.items ?? []).map((excerpt) => ({ excerpt, maxChars })),
        backwards,
        pageFor,
      );
      const navigation = find.navigation?.slice(start, start + items.length);
      const first = navigation?.[0];
      return pageFor({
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
      });
    }
    const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
    const timelinePage = {
      ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
      ...(newestFirst ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY } : {}),
      limit,
      view,
      ...(input.itemTypes === undefined ? {} : { itemTypes: input.itemTypes }),
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    };
    const readPage = (options: TimelinePageOptions) =>
      threadManagement.getTimelinePage(threadId, options);
    const timeline = yield* (
      hidesSiblings ? pageWithoutSiblings(readPage, siblings, timelinePage) : readPage(timelinePage)
    ).pipe(Effect.mapError(threadManagementFailure));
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
    const noticeTexts = yield* loadNoticeTexts(
      threadManagement,
      timeline.items,
      hidesSiblings ? siblings : undefined,
    );
    const header = headerFor(timeline.totalItems);
    const maxTimelinePosition = timeline.items.reduce((max, row) => Math.max(max, row.position), 0);
    const budgetTimelinePosition = maxTimelinePosition > 9999 ? maxTimelinePosition : null;
    const { items, start } = timelineItemsWithinBudget(
      {
        ...header,
        nextPosition: budgetTimelinePosition,
        hasMore: false,
        earlierPosition: budgetTimelinePosition,
      },
      timeline.items.map((row) => ({
        row,
        maxChars,
        messagesOnly: view === "messages",
        messagesByThreadId,
        noticeText: noticeTexts.get(row.item),
        ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
      })),
      newestFirst,
      pageFor,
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
    const readPastEnd = continuesText && items.every((item) => !item.text);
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
    return pageFor({
      ...header,
      items,
      nextPosition: items.at(-1)?.position ?? null,
      hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
      earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
    });
  });

  const sendToThread: OrchestratorMcpServiceShape["sendToThread"] = Effect.fn(
    "OrchestratorMcpService.sendToThread",
  )(function* (scope, input) {
    const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
    yield* assertLiveCallerForOtherThread(scope, parent, target);
    yield* assertTargetWithinLimits(limits, target.thread);
    yield* assertSendableThread(target.thread, parent?.thread.id);
    const watchStore = yield* requestedWatchStore(input, {
      threadWatches,
      fromThread: parent !== undefined,
      byDefault: false,
    });
    if (
      watchStore !== undefined &&
      (scope.thread?.subagent === true ||
        (parent !== undefined && isDelegatedAppThread(parent.thread)))
    )
      return yield* failure(
        "invalid_request",
        "Delegated subagents cannot register thread watches.",
      );
    if (watchStore !== undefined && input.threadId === parent?.thread.id)
      return yield* failure("invalid_request", "A thread cannot watch itself.");
    if (watchStore !== undefined && isDelegatedAppThread(target.thread))
      return yield* failure(
        "invalid_request",
        "Delegated children already wake their parent automatically.",
      );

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
            : isUnsendableThreadError(error)
              ? unsendableThreadFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
        ),
      );
    // The key alone names the send, so a replay under it would drop a different message unseen.
    // Compare with what the first send stored, not the message a user may since have edited.
    // With its events pruned, the replay stands.
    const sent = result.dispatch.storedEvents.find(
      ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
    )?.event;
    if (
      result.dispatch.replayed === true &&
      sent?.type === "message.updated" &&
      sent.payload.text !== input.message
    ) {
      return yield* failure(
        "invalid_request",
        `clientRequestId ${input.clientRequestId} was already used for a different message, so this message was not sent. Use a new clientRequestId.`,
      );
    }
    const watch =
      parent === undefined || watchStore === undefined
        ? undefined
        : yield* watchRun(
            watchStore,
            {
              // A steered send joins a run that may already have a watch in another wake group.
              watchId: ["watch:send", parent.thread.id, input.threadId, result.run.id]
                .concat(input.wakeGroup ?? [])
                .join(":"),
              watcherThreadId: parent.thread.id,
              targetThreadId: input.threadId,
              targetRunId: result.run.id,
              wakeGroup: input.wakeGroup ?? null,
            },
            threadWatchReactor,
          );
    // A Chief of Staff queues every mission, so one that starts at once is no mistake to correct.
    const startedMission =
      result.delivery !== "queued" && parent?.thread.chiefOfStaffScope !== undefined;
    // Fresh and result-asking sends always wait for their own turn, so nothing can deliver them sooner.
    const queueNext =
      mode === "queue" &&
      !startedMission &&
      !input.freshContext &&
      input.outputSchema === undefined &&
      input.threadId !== parent?.thread.id
        ? orchestratorMcpQueueSendNext(
            result.delivery,
            // `hobotnica_queue` is hidden from subagents.
            scope.thread?.subagent === true
              ? undefined
              : { threadId: input.threadId, queuedRunId: result.run.id },
          )
        : undefined;
    const next = [queueNext, watch?.next].filter((part) => part !== undefined).join(" ");
    return {
      threadId: input.threadId,
      link: threadLinkFor(scope, input.threadId, target.thread.title),
      messageId,
      runId: result.run.id,
      ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
      status: result.run.status,
      delivery: result.delivery,
      ...(result.read === undefined ? {} : { read: result.read }),
      ...(watch === undefined ? {} : { watching: watch.watching }),
      ...(next === "" ? {} : { next }),
    } satisfies OrchestratorMcpThreadSendResult;
  });

  const waitForThread: OrchestratorMcpServiceShape["waitForThread"] = Effect.fn(
    "OrchestratorMcpService.waitForThread",
  )(function* (scope, input) {
    const { parent, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
    if (scope.thread?.threadId === input.threadId) {
      // The caller's own run cannot end while this call holds it, whatever the wait asks for.
      if (parent !== undefined && ThreadManagementService.latestActiveRun(parent) !== undefined) {
        return yield* failure(
          "invalid_request",
          "This thread's own run is still active, so waiting on it can never finish. End your turn, or wait on a child thread.",
        );
      }
      if (input.untilDelegatedWorkSettled !== true) {
        return yield* failure(
          "invalid_request",
          "To wait on your own thread, pass untilDelegatedWorkSettled: true or wait on a child thread.",
        );
      }
    }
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
          .getThreadRecords(input.threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["pending"],
          })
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
      // Pre-check descendant modes and remote children BEFORE stopping the parent thread.
      const modeLimited = !hasFullAccess(limits);
      const checkRemoteChildren = Effect.fnUntraced(function* (id: ThreadId) {
        if (!modeLimited) return;
        const { subagents } = yield* threadManagement
          .getThreadRecords(id, ["subagents"])
          .pipe(Effect.mapError(threadManagementFailure));
        if (
          subagents.some((task) => task.origin === "app_owned" && task.remoteChild !== undefined)
        ) {
          return yield* failure(
            "invalid_request",
            "Cannot verify stop authority over a delegated task in a linked environment.",
          );
        }
      });
      yield* checkRemoteChildren(input.threadId);
      const directChildren = yield* threadManagement
        .listAppOwnedChildThreadIds(input.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      yield* checkDelegatedStopModes(
        directChildren,
        (id) => threadManagement.getThreadShell(id).pipe(Effect.mapError(threadManagementFailure)),
        (id) =>
          threadManagement
            .listAppOwnedChildThreadIds(id)
            .pipe(Effect.mapError(threadManagementFailure)),
        (id, descendant) =>
          assertTargetWithinLimits(limits, { id, ...descendant }).pipe(
            Effect.andThen(checkRemoteChildren(id)),
          ),
      );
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
          stopDelegatedTasks: false,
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

import { threadErrorSummary } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  type OrchestrationV2ActiveThreadWatchSummary,
  type OrchestrationV2PendingOperatorAction,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RunId,
  SHELL_ACTIVE_THREAD_WATCHES_MAX_ITEMS,
  ThreadId,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import {
  type PayloadRow,
  type ShellActiveThreadWatchRow,
  type ShellItemCountRow,
  type ShellPendingOperatorActionRow,
  type ShellPendingTurnItemRow,
  type ShellRun,
  type ShellRunItemCountRow,
  type ShellRunRow,
  type ShellThreadCountRow,
  type ShellThreadRow,
  type ShellThreadState,
  activeProviderGoalForShell,
  decodeForkRunIds,
  decodeNullableTimestamp,
  decodeProviderThreadPayload,
  decodeRuntimeRequestPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  decodeValidShellRun,
  defaultOperatorActionSummary,
  linkCardStillAsks,
  operatorActionSummaryForTurnItem,
  pendingRuntimeRequestSummary,
  providerInstanceHistoryForShell,
  secretRequestAsPendingInput,
  shellFromState,
  shellStatusFromStoredRunStatus,
  sortAndCapPendingOperatorActions,
  visibleItemCountForShell,
} from "./helpers.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { ShellRows } from "./shellQueries.ts";

type Deps = Pick<ProjectionReads, "isolateDisplayRow">;

function groupActiveThreadWatches(rows: ReadonlyArray<ShellActiveThreadWatchRow>) {
  const grouped = new Map<ThreadId, Array<OrchestrationV2ActiveThreadWatchSummary>>();
  for (const row of rows) {
    const watcher = ThreadId.make(row.watcher_thread_id);
    const watches = grouped.get(watcher) ?? [];
    if (watches.length >= SHELL_ACTIVE_THREAD_WATCHES_MAX_ITEMS) continue;
    watches.push({
      watchId: row.watch_id,
      targetThreadId: ThreadId.make(row.target_thread_id),
      ...(row.wake_group?.trim() ? { wakeGroup: row.wake_group } : {}),
    });
    grouped.set(watcher, watches);
  }
  return grouped;
}

/** Decodes stored shell rows into thread shells. */
export const makeShellDecoder = (ctx: Deps) => {
  const { isolateDisplayRow } = ctx;

  const pendingOperatorActionsByThreadIdFromRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<ShellPendingOperatorActionRow>,
  ) {
    const grouped = new Map<ThreadId, Array<OrchestrationV2PendingOperatorAction>>();
    for (const row of rows) {
      const threadId = ThreadId.make(row.thread_id);
      const item =
        row.item_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.item_payload_json).pipe(
              Effect.orElseSucceed(() => null),
            );
      const fallback = defaultOperatorActionSummary(row.kind, row.request_kind);
      const list = grouped.get(threadId) ?? [];
      list.push({
        kind: row.kind,
        id: row.action_id,
        summary: operatorActionSummaryForTurnItem(item, fallback),
        createdAt: row.created_at,
      });
      grouped.set(threadId, list);
    }
    const result = new Map<
      ThreadId,
      {
        readonly count: number;
        readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
      }
    >();
    for (const [threadId, list] of grouped) {
      result.set(threadId, sortAndCapPendingOperatorActions(list));
    }
    return result;
  });

  const shellThreadCountMap = (rows: ReadonlyArray<ShellThreadCountRow>) =>
    new Map(rows.map((row) => [ThreadId.make(row.thread_id), row.count] as const));

  const runMapsByThreadId = Effect.fn("ProjectionStore.runMapsByThreadId")(function* (input: {
    readonly runRows: ReadonlyArray<ShellRunRow>;
    readonly itemCountRows: ReadonlyArray<ShellRunItemCountRow>;
    readonly unreadableThreads?: Set<ThreadId>;
  }) {
    const runsByThreadId = new Map<ThreadId, Map<RunId, ShellRun>>();
    for (const row of input.runRows) {
      const threadId = ThreadId.make(row.thread_id);
      const decoded = decodeNullableTimestamp(row.rolled_back_at).pipe(
        Effect.map((rolledBackAt) => ({ ordinal: row.ordinal, rolledBackAt })),
      );
      const run =
        input.unreadableThreads === undefined
          ? yield* decoded
          : yield* isolateDisplayRow(decoded, { threadId, record: "shell run" });
      if (run === null) {
        input.unreadableThreads?.add(threadId);
        continue;
      }
      const runId = RunId.make(row.run_id);
      const existing = runsByThreadId.get(threadId) ?? new Map<RunId, ShellRun>();
      existing.set(runId, run);
      runsByThreadId.set(threadId, existing);
    }
    const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
    for (const row of input.itemCountRows) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
      existing.set(runId, row.item_count);
      itemCountsByThreadId.set(threadId, existing);
    }
    return { runsByThreadId, itemCountsByThreadId };
  });

  const shellItemCountMap = (rows: ReadonlyArray<ShellItemCountRow>) =>
    new Map(rows.map((row) => [ThreadId.make(row.thread_id), row.item_count] as const));

  const pendingBackgroundDataByThreadId = Effect.fn(
    "ProjectionStore.pendingBackgroundDataByThreadId",
  )(function* (input: {
    readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
    readonly pendingTurnItemRows: ReadonlyArray<ShellPendingTurnItemRow>;
    readonly unreadableThreads?: Set<ThreadId>;
  }) {
    const decode = <A>(
      effect: Effect.Effect<A, Schema.SchemaError>,
      threadId: string,
      record: string,
    ) =>
      input.unreadableThreads === undefined
        ? effect
        : isolateDisplayRow(effect, { threadId, record }).pipe(
            Effect.map((value) => {
              if (value === null && threadId.length > 0)
                input.unreadableThreads?.add(ThreadId.make(threadId));
              return value;
            }),
          );
    const providerThreadsByThreadId = new Map<
      ThreadId,
      Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
    >();
    for (const row of input.providerThreadRows) {
      const providerThread = yield* decode(
        decodeProviderThreadPayload(row.payload_json),
        row.thread_id,
        "shell provider thread",
      );
      if (providerThread === null) continue;
      const threadId =
        row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
      if (threadId === null) {
        continue;
      }
      const existing = providerThreadsByThreadId.get(threadId) ?? [];
      existing.push(providerThread);
      providerThreadsByThreadId.set(threadId, existing);
    }

    const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
    for (const row of input.pendingTurnItemRows) {
      const threadId = ThreadId.make(row.thread_id);
      const item = yield* decode(
        decodeTurnItemPayload(row.payload_json),
        threadId,
        "shell turn item",
      );
      if (item === null) continue;
      const turnItem = {
        ...item,
        ...(row.owning_provider_instance_id === null
          ? {}
          : {
              owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
            }),
      };
      const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
      existing.push(turnItem);
      pendingTurnItemsByThreadId.set(threadId, existing);
    }

    return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
  });

  const shellThreadStateFromRow =
    /* Runs once per shell row; the enclosing snapshot or thread read owns the span. */
    Effect.fnUntraced(function* (input: {
      readonly row: ShellThreadRow;
      readonly runsByThreadId: ReadonlyMap<ThreadId, Map<RunId, ShellRun>>;
      readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly shellItemCountsByThreadId: ReadonlyMap<ThreadId, number>;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2TurnItem>
      >;
      readonly activeSubagentCountsByThreadId: ReadonlyMap<ThreadId, number>;
      readonly activeThreadWatchesByThreadId: ReadonlyMap<
        ThreadId,
        ShellThreadState["activeThreadWatches"]
      >;
      readonly pendingOperatorActionsByThreadId: ReadonlyMap<
        ThreadId,
        {
          readonly count: number;
          readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
        }
      >;
    }) {
      const {
        row,
        runsByThreadId,
        itemCountsByThreadId,
        shellItemCountsByThreadId,
        providerThreadsByThreadId,
        pendingTurnItemsByThreadId,
        activeSubagentCountsByThreadId,
        activeThreadWatchesByThreadId,
        pendingOperatorActionsByThreadId,
      } = input;
      const thread = yield* decodeThreadPayload(row.payload_json);
      const latestUserAuthoredMessageAt = yield* decodeNullableTimestamp(
        row.latest_user_authored_message_at,
      );
      const waitingCards = [
        row.pending_secret_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
        row.pending_link_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_link_request_payload_json),
      ]
        .filter((item) => item !== null)
        .filter(
          (item) =>
            item.type !== "link_request" || linkCardStillAsks(item, latestUserAuthoredMessageAt),
        );
      let pendingRuntimeRequest =
        row.pending_request_payload_json !== null
          ? pendingRuntimeRequestSummary(
              yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
            )
          : null;
      if (
        (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") &&
        waitingCards.length > 0
      ) {
        const waitingCard = secretRequestAsPendingInput(
          waitingCards.toSorted(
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
      let terminalFailureItem =
        row.terminal_failure_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
      let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
      let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
      let latestRunRequestedAt = yield* decodeNullableTimestamp(row.latest_run_requested_at);
      let latestRunStartedAt = yield* decodeNullableTimestamp(row.latest_run_started_at);
      let latestRunCompletedAt = yield* decodeNullableTimestamp(row.latest_run_completed_at);
      let latestRunStopRequested = row.latest_run_stop_requested === 1;
      let latestRunBackgroundWake = row.latest_run_background_wake === 1;
      if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
        const blockingFailure = yield* decodeTurnItemPayload(
          row.blocking_failure_payload_json,
        ).pipe(Effect.orElseSucceed(() => null));
        const blocksQueue =
          threadErrorSummary(
            blockingFailure?.type === "error" ? blockingFailure.failure : null,
            row.last_error,
          ).lastErrorClass === "usage_limit";
        if (blocksQueue && blockingFailure !== null) {
          terminalFailureItem = blockingFailure;
          latestRunId = RunId.make(row.blocking_run_id);
          latestRunStopRequested = row.blocking_run_stop_requested === 1;
          latestRunBackgroundWake = row.blocking_run_background_wake === 1;
          latestRunStatus = "failed";
          latestRunRequestedAt = yield* decodeNullableTimestamp(row.blocking_run_requested_at);
          latestRunStartedAt = yield* decodeNullableTimestamp(row.blocking_run_started_at);
          latestRunCompletedAt = yield* decodeNullableTimestamp(row.blocking_run_completed_at);
        }
      }
      const pendingBackgroundTasks = [
        ...derivePendingBackgroundWork({
          latestRun:
            latestRunId === null || latestRunStatus === "idle"
              ? null
              : {
                  id: latestRunId,
                  ordinal: 0,
                  status: latestRunStatus,
                },
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
          activeProviderThreadId: thread.activeProviderThreadId,
          hasActiveRun: row.active_run_id !== null,
          pullRequests: thread.pullRequests,
        }),
      ];
      return {
        thread,
        latestRunId,
        latestRunStatus,
        latestRunRequestedAt,
        latestRunStartedAt,
        latestRunCompletedAt,
        latestRunStopRequested,
        latestRunBackgroundWake,
        activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
        blockedOnThreadWait: deriveBlockedOnThreadWait({
          activeRun:
            row.active_run_id === null || row.active_run_status !== "running"
              ? null
              : { id: RunId.make(row.active_run_id), status: "running" },
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
        }),
        activityRunStartedAt: yield* decodeNullableTimestamp(row.activity_run_started_at),
        activityRunStatus:
          row.activity_run_status === "preparing" ||
          row.activity_run_status === "starting" ||
          row.activity_run_status === "running" ||
          row.activity_run_status === "waiting"
            ? row.activity_run_status
            : null,
        ...threadErrorSummary(
          terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
          row.last_error,
        ),
        pendingRuntimeRequest,
        activeSubagentCount: activeSubagentCountsByThreadId.get(thread.id) ?? 0,
        activeThreadWatches: activeThreadWatchesByThreadId.get(thread.id) ?? [],
        pendingOperatorActionCount: pendingOperatorActionsByThreadId.get(thread.id)?.count ?? 0,
        pendingOperatorActions: pendingOperatorActionsByThreadId.get(thread.id)?.actions ?? [],
        latestUserMessageAt: yield* decodeNullableTimestamp(row.latest_user_message_at),
        latestUserAuthoredMessageAt,
        hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
        pendingBackgroundTasks,
        providerInstanceHistory: providerInstanceHistoryForShell({
          threadId: thread.id,
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
        }),
        goal: activeProviderGoalForShell(
          providerThreadsByThreadId.get(thread.id) ?? [],
          thread.activeProviderThreadId,
        ),
        itemCount: shellItemCountsByThreadId.get(thread.id) ?? 0,
        updatedAt: thread.updatedAt,
        runsById: runsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        inheritedRunIds:
          row.fork_run_ids_json === null
            ? null
            : new Set(yield* decodeForkRunIds(row.fork_run_ids_json)),
        itemCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
      } satisfies ShellThreadState;
    });

  // Shared by single-thread and batch shell reads so both validate invalid_current_run_payload identically.
  const decodeShellRows = Effect.fnUntraced(function* (
    {
      targetThreadIds,
      threadRows,
      runRows,
      itemCountRows,
      shellItemCountRows,
      providerThreadRows,
      pendingTurnItemRows,
      activeSubagentCountRows,
      activeThreadWatchRows,
      pendingOperatorActionRows,
    }: ShellRows,
    strict: boolean,
  ) {
    const unreadableThreads = strict ? undefined : new Set<ThreadId>();
    const { runsByThreadId, itemCountsByThreadId } = yield* runMapsByThreadId({
      runRows,
      itemCountRows,
      ...(unreadableThreads === undefined ? {} : { unreadableThreads }),
    });
    const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
    const activeSubagentCountsByThreadId = shellThreadCountMap(activeSubagentCountRows);
    const activeThreadWatchesByThreadId = groupActiveThreadWatches(activeThreadWatchRows);
    const pendingOperatorActionsByThreadId =
      yield* pendingOperatorActionsByThreadIdFromRows(pendingOperatorActionRows);
    const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
      yield* pendingBackgroundDataByThreadId({
        providerThreadRows,
        pendingTurnItemRows,
        ...(unreadableThreads === undefined ? {} : { unreadableThreads }),
      });
    const states = (yield* Effect.forEach(threadRows, (row) => {
      if (unreadableThreads?.has(ThreadId.make(row.thread_id))) return Effect.succeed(null);
      const decoded = decodeValidShellRun(row.invalid_current_run_payload).pipe(
        Effect.andThen(
          shellThreadStateFromRow({
            row,
            runsByThreadId,
            itemCountsByThreadId,
            shellItemCountsByThreadId,
            providerThreadsByThreadId,
            pendingTurnItemsByThreadId,
            activeSubagentCountsByThreadId,
            activeThreadWatchesByThreadId,
            pendingOperatorActionsByThreadId,
          }),
        ),
      );
      return strict
        ? decoded
        : isolateDisplayRow(decoded, {
            threadId: row.thread_id,
            record: "thread shell",
          });
    })).filter((state) => state !== null);
    const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));

    return states
      .filter((state) => targetThreadIds.has(state.thread.id))
      .map((state) =>
        shellFromState({
          state,
          visibleItemCount: visibleItemCountForShell({
            threadId: state.thread.id,
            statesByThreadId,
          }),
        }),
      );
  });

  return { pendingBackgroundDataByThreadId, decodeShellRows };
};

export type ShellDecoder = ReturnType<typeof makeShellDecoder>;

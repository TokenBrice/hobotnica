import { applyOrchestrationV2ThreadVisit, ThreadId } from "@hobotnica/contracts";
import { applyThreadPullRequestLinkUpdate } from "../sourceControl/threadPullRequests.ts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import { preserveRunRecordedFields } from "@hobotnica/shared/orchestrationV2RunMerge";
import {
  latestRootProviderFailure,
  latestUnheldRun,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@hobotnica/contracts";
import { idleCompactionOf, isQueuedProviderThreadPlaceholder, RunId } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import {
  EVENT_TOUCHES_THREAD,
  type ProjectionStoreV2Shape,
  attributePendingBackgroundTasks,
  isRolledBackBeforeFork,
  normalizeLegacyRollback,
  recordedWorktreeCleanup,
  upsertById,
  upsertProviderTurn,
  withLocalVisibleTurnItems,
} from "./projection/helpers.ts";
import { acquireProjectionServices } from "./projection/context.ts";
import { makeProjectionReads } from "./projection/ProjectionReads.ts";
import { makeProjectionTimeline } from "./projection/ProjectionTimeline.ts";
import { makeProjectionShell } from "./projection/ProjectionShell.ts";
import { makeProjectionWriter } from "./projection/ProjectionWriter.ts";

export { ProjectionStoreThreadNotFoundError, ProjectionStoreV2Error } from "./projection/errors.ts";
export {
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type HandoffHistoryItem,
  type HydratedDelegatedTask,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type OlderSettledThreadsListing,
  type OlderSettledThreadsQuery,
  type ProjectionCheckpointContext,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionPendingUserInputs,
  type ProjectionProviderControlContext,
  type ProjectionProviderControlTarget,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionRecoveryKind,
  type ProjectionRuntimeRecoveryState,
  type ProjectionRuntimeResponseContext,
  type ProjectionSettlementCandidate,
  type ProjectionStoreV2Shape,
  type ProjectionThreadProviderContext,
  type ProjectionThreadPullRequests,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionUsageLimitObservation,
  type ProviderBatchProjection,
  ProviderBatchProjectionState,
  type ShellSnapshotOptions,
  type ThreadSubagentPageRow,
  decodeProviderThreadPayload,
  decodeSubagentPayload,
  decodeTurnItemPayload,
  encodeProviderThreadPayload,
  encodeSubagentPayload,
  encodeTurnItemPayload,
  writeThreadTouches,
} from "./projection/helpers.ts";

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "hobotnica/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

// Restrict the existing operator-action query to candidates from the pending indexes.
// Keep both reads on one snapshot so an archive cannot race the eligibility check.
export const listActivePendingOperatorActions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ProjectionStoreV2;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const candidates = yield* sql<{ thread_id: string }>`
        WITH candidates AS (
          SELECT thread_id FROM orchestration_v2_projection_runtime_requests
            INDEXED BY orchestration_v2_projection_requests_recovery_idx
            WHERE status = 'pending'
          UNION
          SELECT r.thread_id FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_recovery_idx
            CROSS JOIN orchestration_v2_projection_turn_items item
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
            WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              AND r.status <> 'queued' AND item.thread_id = r.thread_id AND item.run_id = r.run_id
              AND item.type = 'secret_request' AND item.status = 'waiting'
          UNION
          SELECT thread_id FROM orchestration_v2_projection_subagents
            INDEXED BY orchestration_v2_projection_subagents_settled_idx
            WHERE status = 'paused' AND origin = 'app_owned'
        )
        SELECT c.thread_id FROM candidates c
          CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
          WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      `;
      return yield* store.listPendingOperatorActions(
        candidates.map((row) => ThreadId.make(row.thread_id)),
      );
    }),
  );
}).pipe(
  NodeSqliteClient.readOnly,
  Effect.withSpan("ProjectionStore.listActivePendingOperatorActions"),
);

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (next.completionDelivery !== undefined || current?.completionDelivery === undefined) {
    return next;
  }
  return { ...next, completionDelivery: current.completionDelivery };
}

export function emptyProjection(
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
): OrchestrationV2ThreadProjection {
  return {
    thread: event.payload,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: event.occurredAt,
  };
}

export function applyToProjection(
  projection: OrchestrationV2ThreadProjection,
  event: OrchestrationV2DomainEvent,
): OrchestrationV2ThreadProjection {
  const base = {
    ...projection,
    thread: EVENT_TOUCHES_THREAD[event.type]
      ? { ...projection.thread, updatedAt: event.occurredAt }
      : projection.thread,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "wake-group.updated":
    case "wave.created":
    case "wave.synthesis.updated":
    case "wave.member.launched":
    case "wave.member.settled":
    case "wave.stopping":
    case "wave.settled":
      return projection;
    // Turn checkpoints and rewind were removed; their historical events replay as no-ops.
    case "thread.checkpoint-operation.updated":
    case "run.checkpoint.updated":
      return projection;
    case "thread.worktree-cleanup.updated":
      return {
        ...projection,
        thread: { ...projection.thread, ...event.payload },
      };
    case "run.workspace-artifact.updated":
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          run.id === event.payload.runId && run.workspace === undefined
            ? { ...run, workspace: event.payload.workspace }
            : run,
        ),
      };
    case "thread.pull-request-link-updated":
      return {
        ...projection,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.metadata-updated":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
      return {
        ...base,
        thread: {
          ...event.payload,
          ...recordedWorktreeCleanup(projection.thread),
        },
      };
    // Reordering, repeated role changes and PR refreshes keep the orchestrator's activity time.
    case "thread.active-reordered":
    case "thread.chief-of-staff-updated":
    case "thread.tags-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return {
        ...base,
        thread: {
          ...event.payload,
          ...recordedWorktreeCleanup(projection.thread),
        },
        updatedAt: event.payload.updatedAt,
      };
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: {
          ...event.payload,
          ...recordedWorktreeCleanup(projection.thread),
        },
      };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated":
      return withLocalVisibleTurnItems({
        ...base,
        runs: upsertById(
          base.runs,
          preserveRunRecordedFields(
            base.runs.find((run) => run.id === event.payload.id),
            normalizeLegacyRollback(event.payload),
          ),
        ),
      });
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated":
      return withLocalVisibleTurnItems({
        ...base,
        attempts: upsertById(base.attempts, event.payload),
      });
    case "node.updated":
      return {
        ...base,
        nodes: upsertById(base.nodes, event.payload),
      };
    case "delegated_task.paused":
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertById(
          base.subagents,
          preserveCompletionDelivery(
            base.subagents.find((task) => task.id === event.payload.id),
            event.payload,
          ),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertById(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: base.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? {
                ...base.thread,
                activeProviderThreadId: event.payload.id,
              }
            : base.thread,
        providerThreads: upsertById(
          base.providerThreads,
          attributePendingBackgroundTasks(
            event.payload,
            base.providerThreads.find((thread) => thread.id === event.payload.id),
            event.runId,
            event.occurredAt,
          ),
        ),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertProviderTurn(base.providerTurns, event.payload),
      };
    case "runtime-request.updated":
      return {
        ...base,
        runtimeRequests: upsertById(base.runtimeRequests, event.payload),
      };
    case "message.updated":
      return {
        ...base,
        messages: upsertById(base.messages, event.payload),
      };
    case "turn-item.updated":
      return withLocalVisibleTurnItems({
        ...base,
        turnItems: upsertById(base.turnItems, event.payload),
      });
    case "plan.updated":
      return {
        ...base,
        plans: upsertById(base.plans, event.payload),
      };
    case "checkpoint-scope.created":
      return {
        ...base,
        checkpointScopes: upsertById(base.checkpointScopes, event.payload),
      };
    case "context-handoff.updated":
      return {
        ...base,
        contextHandoffs: upsertById(base.contextHandoffs, event.payload),
      };
    case "context-transfer.created":
    case "context-transfer.updated":
      return {
        ...base,
        contextTransfers: upsertById(base.contextTransfers, event.payload),
      };
  }
}

function runRolledBackAt(run: Pick<OrchestrationV2Run, "status" | "rolledBackAt">) {
  return run.status === "rolled_back" ? (run.rolledBackAt ?? null) : null;
}

export function forkInheritedRunOrdinals(
  runs: ReadonlyArray<OrchestrationV2Run>,
  forkCreatedAt: DateTime.Utc,
): Map<RunId, number> {
  return new Map(
    runs
      .filter((run) => !isRolledBackBeforeFork(runRolledBackAt(run), forkCreatedAt))
      .map((run) => [run.id, run.ordinal]),
  );
}

/** The thread shell's latest run, read from an in-memory projection. */
export function projectionShellLatestRun(projection: OrchestrationV2ThreadProjection) {
  const providerSession =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  // Hobotnica's own idle compactions stay out of the shell unless they fail, so thread lists,
  // notifications and the relay keep presenting the user's last turn.
  const runs = projection.runs.filter((run) => !isSilentRunForShell(run, projection));
  const latestRun =
    usageLimitRunPresentedAsLatest(
      runs,
      projection.turnItems,
      providerSession?.lastError ?? null,
    ) ?? latestUnheldRun(runs);
  return { providerSession, runs, latestRun };
}

/** The error class the thread shell presents for an in-memory projection. */
export function projectionLastErrorClass(projection: OrchestrationV2ThreadProjection) {
  const { providerSession, latestRun } = projectionShellLatestRun(projection);
  return threadErrorSummary(
    latestRootProviderFailure(latestRun, projection.turnItems),
    providerSession?.lastError ?? null,
  ).lastErrorClass;
}

function isSilentRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
): boolean {
  return (
    run.status !== "failed" &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && idleCompactionOf(message) !== undefined,
    ) &&
    !projection.turnItems.some(
      (item) => item.runId === run.id && item.type === "compaction" && item.status === "failed",
    )
  );
}
export const layer: Layer.Layer<ProjectionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const services = yield* acquireProjectionServices;
    const { wakeGroups, taskTimeouts } = services;
    const readsContext = { ...services, ...makeProjectionReads(services) };
    const timelineContext = { ...readsContext, ...(yield* makeProjectionTimeline(readsContext)) };
    const shellContext = { ...timelineContext, ...makeProjectionShell(timelineContext) };
    const writerContext = { ...shellContext, ...makeProjectionWriter(shellContext) };
    const {
      apply,
      canStartQueuedRun,
      delegatedHistoryRevision,
      findThread,
      getAssistantMessageItem,
      getCheckpointContext,
      getDelegatedChildControls,
      getDelegatedForkHistory,
      getForkSourceRunIds,
      getHeldQueuedRuns,
      getLimitRecoveryCandidates,
      getLimitRecoveryWakeAt,
      getUsageLimitObservations,
      getMessageCount,
      getMessagesById,
      getNextTurnItemOrdinal,
      getPendingNativeUserInputs,
      getPlan,
      getProviderControlContext,
      getPullRequestSnapshot,
      getRecoveryThreadIds,
      getRun,
      getRunCardRecords,
      getRunCount,
      getRunMessage,
      getRunProviderRecords,
      getRunningTurnContext,
      getRuntimeRecoveryProjection,
      getRuntimeRequest,
      getRuntimeResponseContext,
      getSettlementCandidates,
      getShellSnapshot,
      getInactiveThreadStatuses,
      getSubagentCount,
      getSubagentStatuses,
      getThread,
      getThreadAttachmentIds,
      getThreadHistoryPage,
      getThreadProjection,
      getThreadProviderContext,
      getThreadRecords,
      getThreadShell,
      getThreadSnapshot,
      getThreadSnapshotWindow,
      getThreadWorktreePaths,
      getThreadsWithPullRequests,
      getTimelinePage,
      getTurnItem,
      getTurnStartContext,
      getTurnStartHistory,
      getHandoffItems,
      getBoundedHandoffItems,
      sumTurnStartHistory,
      getUnreadableThreadIds,
      hasPendingDelegatedCompletion,
      hasRunInterruptRequest,
      hasUnpairedRunInterruptRequest,
      isNodeStored,
      listActiveShellIndex,
      listActiveSubagentThreadIds,
      listActiveThreads,
      findChiefOfStaffThreadId,
      listChiefOfStaffThreadIds,
      listChiefOfStaffByProject,
      countActiveLaunchedByThreadId,
      countActiveLaunchedByThreadIds,
      listAppOwnedChildThreadIds,
      listOlderSettledThreads,
      listOpenDelegatedTasks,
      listPausedDelegatedTasks,
      findDelegatedTaskByChildThread,
      listPendingOperatorActions,
      listThreadSubagentsPage,
      readShellSnapshot,
      searchThread,
      searchThreadStream,
    } = writerContext;

    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args): Effect.Effect<A, E, R> =>
        method(...args).pipe(NodeSqliteClient.readOnly);

    return {
      apply,
      wakeGroups: Effect.succeed(wakeGroups),
      taskTimeouts: Effect.succeed(taskTimeouts),
      getShellSnapshot: readOnReader(getShellSnapshot),
      getInactiveThreadStatuses: readOnReader(getInactiveThreadStatuses),
      getPullRequestSnapshot: readOnReader(getPullRequestSnapshot),
      listActiveSubagentThreadIds: readOnReader(listActiveSubagentThreadIds),
      listActiveShellIndex: readOnReader(listActiveShellIndex),
      listActiveThreads: readOnReader(listActiveThreads),
      findChiefOfStaffThreadId: readOnReader(findChiefOfStaffThreadId),
      listChiefOfStaffThreadIds: readOnReader(listChiefOfStaffThreadIds),
      listChiefOfStaffByProject: readOnReader(listChiefOfStaffByProject),
      countActiveLaunchedByThreadId: readOnReader(countActiveLaunchedByThreadId),
      countActiveLaunchedByThreadIds: readOnReader(countActiveLaunchedByThreadIds),
      readShellSnapshot: readOnReader(readShellSnapshot),
      listOlderSettledThreads: readOnReader(listOlderSettledThreads),
      getThreadShell: readOnReader(getThreadShell),
      listPendingOperatorActions: readOnReader(listPendingOperatorActions),
      getThread: readOnReader(getThread),
      findThread: readOnReader(findThread),
      getSettlementCandidates: readOnReader(getSettlementCandidates),
      getThreadsWithPullRequests: readOnReader(getThreadsWithPullRequests),
      getThreadWorktreePaths: readOnReader(getThreadWorktreePaths),
      getThreadProjection: readOnReader(getThreadProjection),
      getTurnStartContext: readOnReader(getTurnStartContext),
      getTurnStartHistory: readOnReader(getTurnStartHistory),
      getHandoffItems: readOnReader(getHandoffItems),
      getBoundedHandoffItems: readOnReader(getBoundedHandoffItems),
      sumTurnStartHistory: readOnReader(sumTurnStartHistory),
      getRuntimeRecoveryProjection: readOnReader(getRuntimeRecoveryProjection),
      getRunningTurnContext: readOnReader(getRunningTurnContext),
      getThreadProviderContext: readOnReader(getThreadProviderContext),
      getRuntimeResponseContext: readOnReader(getRuntimeResponseContext),
      getCheckpointContext: readOnReader(getCheckpointContext),
      getRunMessage: readOnReader(getRunMessage),
      getDelegatedChildControls: readOnReader(getDelegatedChildControls),
      getRun: readOnReader(getRun),
      canStartQueuedRun: readOnReader(canStartQueuedRun),
      getHeldQueuedRuns: readOnReader(getHeldQueuedRuns),
      getPendingNativeUserInputs: readOnReader(getPendingNativeUserInputs),
      hasUnpairedRunInterruptRequest: readOnReader(hasUnpairedRunInterruptRequest),
      hasRunInterruptRequest: readOnReader(hasRunInterruptRequest),
      getSubagentStatuses: readOnReader(getSubagentStatuses),
      getRunProviderRecords: readOnReader(getRunProviderRecords),
      getRunCardRecords: readOnReader(getRunCardRecords),
      isNodeStored: readOnReader(isNodeStored),
      getMessageCount: readOnReader(getMessageCount),
      getSubagentCount: readOnReader(getSubagentCount),
      listThreadSubagentsPage: readOnReader(listThreadSubagentsPage),
      listPausedDelegatedTasks: readOnReader(listPausedDelegatedTasks)(),
      listOpenDelegatedTasks: readOnReader(listOpenDelegatedTasks)(),
      findDelegatedTaskByChildThread: readOnReader(findDelegatedTaskByChildThread),
      getRunCount: readOnReader(getRunCount),
      listAppOwnedChildThreadIds: readOnReader(listAppOwnedChildThreadIds),
      hasPendingDelegatedCompletion: readOnReader(hasPendingDelegatedCompletion),
      getNextTurnItemOrdinal: readOnReader(getNextTurnItemOrdinal),
      getTurnItem: readOnReader(getTurnItem),
      getMessagesById: readOnReader(getMessagesById),
      getAssistantMessageItem: readOnReader(getAssistantMessageItem),
      getDelegatedForkHistory: readOnReader(getDelegatedForkHistory),
      getDelegatedHistoryRevision: readOnReader(delegatedHistoryRevision),
      getForkSourceRunIds: readOnReader(getForkSourceRunIds),
      getThreadRecords: (threadId, fields, filter) =>
        getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly),
      getRuntimeRequest: readOnReader(getRuntimeRequest),
      getPlan: readOnReader(getPlan),
      getProviderControlContext: readOnReader(getProviderControlContext),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getUsageLimitObservations: readOnReader(getUsageLimitObservations),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readOnReader(getThreadSnapshot),
      getThreadSnapshotWindow: readOnReader(getThreadSnapshotWindow),
      getTimelinePage: readOnReader(getTimelinePage),
      getThreadHistoryPage: readOnReader(getThreadHistoryPage),
      searchThread: readOnReader(searchThread),
      searchThreadStream,
      getThreadAttachmentIds: readOnReader(getThreadAttachmentIds),
    } satisfies ProjectionStoreV2Shape;
  }),
);

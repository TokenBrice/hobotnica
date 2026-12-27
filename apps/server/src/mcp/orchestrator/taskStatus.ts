import {
  MAX_WAVE_SEATS,
  type RunId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type NodeId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskStatusInput,
  type OrchestratorMcpTaskStatusResult,
  type OrchestratorMcpWaveStatusResult,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpTaskBatchStatusResult,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  decodeDelegatedTaskRow,
  lifecycleHasActiveWork,
} from "../../orchestration-v2/orchestrator/delegatedTaskReducer.ts";
import type { SubagentActivityHub } from "../../orchestration-v2/SubagentActivityHub.ts";
import {
  checkDelegatedStopModes,
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
} from "../McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "../delegatedTaskModes.ts";
import {
  WAVE_PAGE_MAX_DETAIL,
  WAVE_PAGE_DETAIL_HINT,
  WAVE_PAGE_NEXT_PAGE,
  WAVE_PAGE_NEXT_PAGE_DETAIL,
  WAVE_PAGE_NEXT_TRUNCATED,
  type WaveStatusMember,
  batchEnvelope,
  batchWake,
  callToolResultBytes,
  compactTaskResult,
  compactWaveMemberWithin,
  decodeStatusCursor,
  encodeStatusCursor,
  oversizedBatchTask,
  toolResultBytes,
  waveCounts,
  waveMemberWithin,
  wavePageUnlisted,
} from "./resultFormat.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  THREAD_READ_RESULT_MAX_BYTES,
  agentStopReason,
  errorMessage,
  failure,
  stableCommandId,
  threadManagementFailure,
} from "./access.ts";
import { isTerminalTaskStatus, taskReadIsActionable } from "./taskResults.ts";
import type { makeTaskResults } from "./taskResults.ts";
import type { makeAccess } from "./access.ts";
import type { OrchestratorMcpServiceShape } from "../OrchestratorMcpService.ts";

const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "parent", eventType: "delegated_task.paused" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;

const encodeWaveSelection = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Array(Schema.Int), Schema.Boolean])),
);
const encodeBatchSelection = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.Boolean, Schema.Array(Schema.String)])),
);
const isTaskStatusInput = Schema.is(OrchestratorMcpTaskStatusInput);
const isTaskCancelInput = Schema.is(OrchestratorMcpTaskCancelInput);

export const makeTaskStatus = (
  {
    threadManagement,
    activity,
  }: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly activity: SubagentActivityHub["Service"];
  },
  access: ReturnType<typeof makeAccess>,
  taskResults: ReturnType<typeof makeTaskResults>,
) => {
  const { isTaskOn, prepareTaskRead, prepareTaskResult, taskNotFound, taskResponse } = taskResults;

  const { findWave, loadTasks, loadThreadRecords, requestKey, requireCapability, waveNotFound } =
    access;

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

  const inspectWave = Effect.fn("OrchestratorMcpService.inspectWave")(function* (
    scope: McpThreadInvocationScope,
    selector: string,
    { cursor, seatIndex, seatIndexes, detail }: OrchestratorMcpTaskStatusInput,
  ) {
    const recorded = yield* findWave(scope.thread.threadId, selector);
    if (recorded === undefined) return yield* waveNotFound(selector);
    const { wave } = recorded;
    const waveId = wave.wave_id;
    // A deleted child clears its member's thread; it leaves the wave's pages and counts.
    const members = recorded.members.filter(
      (member) => member.task_id === null || member.thread_id !== null,
    );
    const indexes = seatIndex === undefined ? seatIndexes : [seatIndex];
    const selection =
      indexes === undefined ? waveId : encodeWaveSelection([waveId, indexes, detail ?? false]);
    const start = cursor === undefined ? 0 : decodeStatusCursor(cursor, selection);
    // Ordinary wave cursors refer to stable seat numbers, even after a deletion.
    const last = indexes === undefined ? recorded.members.at(-1)?.seat_index : indexes.length - 1;
    if (start === undefined || (cursor !== undefined && (last === undefined || start > last))) {
      return yield* failure(
        "invalid_request",
        `The cursor does not belong to wave ${waveId}. Omit cursor to read its first page.`,
      );
    }
    const remaining: typeof members = [];
    if (indexes === undefined) {
      remaining.push(...members.filter((member) => member.seat_index >= start));
    } else {
      for (const index of indexes.slice(start)) {
        const member = recorded.members.find((candidate) => candidate.seat_index === index);
        if (member === undefined) {
          return yield* failure(
            "invalid_request",
            `Wave ${waveId} has seatIndex 0 to ${wave.total_members - 1}.`,
          );
        }
        if (member.task_id !== null && member.thread_id === null) {
          return yield* failure(
            "task_not_found",
            `seatIndex ${index} of wave ${waveId} was deleted with its thread.`,
          );
        }
        remaining.push(member);
      }
    }
    const envelope = {
      waveId,
      status: wave.status,
      counts: waveCounts(members.map((member) => member.status)),
    };
    let recovered = false;
    const refresh = Effect.fnUntraced(function* (entries: Array<WaveStatusMember>) {
      if (!recovered) return;
      const latest = yield* findWave(scope.thread.threadId, waveId);
      if (latest === undefined) return yield* waveNotFound(waveId);
      const visible = latest.members.filter(
        (member) => member.task_id === null || member.thread_id !== null,
      );
      envelope.status = latest.wave.status;
      envelope.counts = waveCounts(visible.map((member) => member.status));
      for (const [index, entry] of entries.entries()) {
        const updated = visible.find((member) => member.seat_index === entry.seatIndex);
        if (updated !== undefined) entries[index] = { ...entry, status: updated.status };
      }
    });
    const nextPage =
      seatIndexes === undefined
        ? detail
          ? WAVE_PAGE_NEXT_PAGE_DETAIL
          : WAVE_PAGE_NEXT_PAGE
        : `More seats remain: call task_status({ waveId, seatIndexes, cursor: nextCursor${detail ? ", detail: true" : ""} }).`;
    let used = callToolResultBytes({
      ...envelope,
      nextCursor: encodeStatusCursor(selection, wave.total_members),
      next: `${nextPage} ${WAVE_PAGE_DETAIL_HINT} ${WAVE_PAGE_NEXT_TRUNCATED} ${wavePageUnlisted(wave.total_members)}`,
      members: [],
    });
    const entries: Array<WaveStatusMember> = [];
    let unlisted: number | undefined;
    for (const member of remaining.slice(0, detail ? WAVE_PAGE_MAX_DETAIL : MAX_WAVE_SEATS)) {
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
      const prepared =
        task === undefined ? undefined : yield* prepareTaskResult(scope, task, false, wave.status);
      const repaired = prepared !== undefined && "recovered" in prepared;
      if (repaired) recovered = true;
      const seat = {
        seatIndex: member.seat_index,
        label: member.label,
        status: member.status,
        ...(member.launch_failure_reason === null
          ? {}
          : { launchFailureReason: member.launch_failure_reason }),
      };
      if (seatIndex !== undefined) {
        // One seat returns task_status({ taskId })'s payload, uncut, so it needs no second read. It
        // leaves the completion delivery unclaimed.
        const task =
          prepared === undefined
            ? null
            : yield* withTelemetry(taskResponse(prepared, true), wave.thread_id);
        entries.push({ ...seat, task });
        yield* refresh(entries);
        return { ...envelope, nextCursor: null, members: entries };
      }
      const record = prepared?.result ?? null;
      const row: WaveStatusMember = {
        ...seat,
        task:
          record === null
            ? null
            : detail
              ? yield* withTelemetry(record, wave.thread_id)
              : compactTaskResult(record),
      };
      const entry = (detail ? waveMemberWithin : compactWaveMemberWithin)(
        row,
        // Later members join only whole; one that needs cutting starts the next page.
        entries.length === 0 ? budget : Number.POSITIVE_INFINITY,
      );
      // The refresh can grow a recovered member's status in both copies of the MCP result.
      const bytes = toolResultBytes(repaired ? { ...entry, status: "interrupted" } : entry) + 2;
      if (entries.length > 0 && bytes > budget) break;
      if (task !== undefined && entry.task === null) unlisted = member.seat_index;
      entries.push(entry);
      used += bytes;
    }
    yield* refresh(entries);
    const following = remaining[entries.length];
    const nextCursor =
      following === undefined
        ? null
        : encodeStatusCursor(
            selection,
            indexes === undefined ? following.seat_index : start + entries.length,
          );
    const truncated = entries.some(
      (entry) => entry.task !== null && entry.task.summaryTruncated === true,
    );
    const next = [
      ...(nextCursor === null ? [] : [nextPage]),
      ...(entries.length > 0 && (!detail || nextCursor !== null || truncated)
        ? [WAVE_PAGE_DETAIL_HINT]
        : []),
      ...(truncated ? [WAVE_PAGE_NEXT_TRUNCATED] : []),
      ...(unlisted === undefined ? [] : [wavePageUnlisted(unlisted)]),
    ].join(" ");
    const page = {
      ...envelope,
      nextCursor,
      ...(next === "" ? {} : { next }),
      members: entries,
    } satisfies OrchestratorMcpWaveStatusResult;
    // A nested wave ID can exceed the cap even with every task omitted.
    if (
      (recovered || used > THREAD_READ_RESULT_MAX_BYTES) &&
      callToolResultBytes(page) > THREAD_READ_RESULT_MAX_BYTES
    )
      return yield* failure("invalid_request", "Wave ID exceeds the page cap. Read by taskId.");
    return page;
  });

  const inspectTasks = Effect.fn("OrchestratorMcpService.inspectTasks")(function* (
    scope: McpThreadInvocationScope,
    taskIds: ReadonlyArray<NodeId>,
    cursor: string | undefined,
    detail: boolean,
  ) {
    const selection = encodeBatchSelection([detail, taskIds]);
    const start = cursor === undefined ? 0 : decodeStatusCursor(cursor, selection);
    if (start === undefined || start >= taskIds.length) {
      return yield* failure(
        "invalid_request",
        "The cursor does not belong to this taskIds batch. Repeat the original order and detail.",
      );
    }
    const owner = scope.thread.threadId;
    const remaining = taskIds.slice(start);
    const own = yield* loadTasks(owner, remaining);
    type Row = OrchestratorMcpTaskBatchStatusResult["tasks"][number];
    const tasks: Row[] = [];
    let used = 0;
    let wake: string | undefined;
    let page: Omit<OrchestratorMcpTaskBatchStatusResult, "tasks"> = {};
    for (const id of remaining) {
      const task = own.find((candidate) => candidate.id === id && isTaskOn(candidate, owner));
      if (task === undefined) return yield* taskNotFound(scope, id);
      const record = taskResponse(yield* prepareTaskResult(scope, task), true);
      const response = detail ? yield* withTelemetry(record, owner) : record;
      const offset = start + tasks.length + 1;
      const nextCursor =
        offset < taskIds.length ? encodeStatusCursor(selection, offset) : undefined;
      if (!detail) wake ??= batchWake(response.next);
      const candidate = batchEnvelope(nextCursor, detail, wake);
      const row = detail ? response : compactTaskResult(response);
      const bytes = toolResultBytes(row);
      if (
        used + bytes + callToolResultBytes({ ...candidate, tasks: [] }) >
        THREAD_READ_RESULT_MAX_BYTES
      ) {
        if (tasks.length > 0) break;
        // An oversized first record gets a page to itself, keeping the cursor moving.
        const envelope = batchEnvelope(nextCursor, detail, batchWake(response.next), true);
        const budget =
          THREAD_READ_RESULT_MAX_BYTES - callToolResultBytes({ ...envelope, tasks: [] });
        const fitted = oversizedBatchTask(response, detail, budget);
        if (fitted === undefined)
          return yield* failure(
            "invalid_request",
            `Task IDs at index ${start} exceed the batch cap. Read the task with task_status({ taskId }).`,
          );
        return { ...envelope, tasks: [fitted] };
      }
      page = candidate;
      tasks.push(row);
      used += bytes + 2;
    }
    return { ...page, tasks } satisfies OrchestratorMcpTaskBatchStatusResult;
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
    if (input.cursor !== undefined && input.waveId === undefined && input.taskIds === undefined) {
      return yield* failure("invalid_request", "Pass cursor only with waveId or taskIds.");
    }
    if (
      input.seatIndex !== undefined &&
      (input.waveId === undefined || input.cursor !== undefined)
    ) {
      return yield* failure(
        "invalid_request",
        "Pass seatIndex only with waveId, and not with cursor.",
      );
    }
    if (!isTaskStatusInput(input)) {
      return yield* failure(
        "invalid_request",
        "Pass exactly one of taskId, taskIds (1 to 20), or waveId with optional seatIndex or seatIndexes (1 to 8 distinct).",
      );
    }
    if (input.waveId !== undefined) return yield* inspectWave(scope, input.waveId, input);
    if (input.taskIds !== undefined)
      return yield* inspectTasks(scope, input.taskIds, input.cursor, input.detail ?? false);
    const prepared = yield* prepareTaskRead(scope, input.taskId!);
    yield* prepared.acknowledge();
    return yield* withTelemetry(taskResponse(prepared, true), scope.thread.threadId);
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
      // A pause the server is about to continue is not recorded as observed by this caller.
      const pause =
        Option.isSome(waited) && !prepared.autoContinuing ? prepared.result.pause : undefined;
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
      if (taskReadIsActionable(initial)) {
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
        Stream.filter(taskReadIsActionable),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const cancelTask: OrchestratorMcpServiceShape["cancelTask"] = Effect.fn(
    "OrchestratorMcpService.cancelTask",
  )(function* (callerScope, input) {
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
      const recorded = yield* findWave(parentId, input.waveId);
      if (recorded === undefined) return yield* waveNotFound(input.waveId);
      const waveId = recorded.wave.wave_id;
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
    // Stop preserves queued turns for Resume. Cancel only the task's turns and its parent's follow-ups.
    const taskOwning = (
      run: OrchestrationV2Run,
      { thread, runs }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    ) =>
      run.delegatedTaskId ??
      // An unbound turn follows the task before it. A turn cancelled in the queue never ran.
      runs
        .filter(
          (other) =>
            other.ordinal < run.ordinal &&
            other.delegatedTaskId !== undefined &&
            !(other.status === "cancelled" && other.startedAt === null),
        )
        .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.delegatedTaskId ??
      (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : taskId);
    const queuedTaskRuns = Effect.fnUntraced(function* (
      projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    ) {
      const queued = projection.runs.filter(
        (run) => run.status === "queued" && taskOwning(run, projection) === taskId,
      );
      const bound = (run: OrchestrationV2Run) =>
        run.delegatedTaskId !== undefined || run.id === current.childRunId;
      const messageIds = queued.filter((run) => !bound(run)).map((run) => run.userMessageId);
      if (messageIds.length === 0) return queued;
      const messages = yield* threadManagement.getMessagesById(childThreadId, messageIds);
      return queued.filter(
        (run) => bound(run) || messages.get(run.userMessageId)?.senderThreadId === parentId,
      );
    });
    const cancelQueued = (
      runs: ReadonlyArray<OrchestrationV2Run>,
      dispatch: typeof threadManagement.dispatch,
    ) =>
      Effect.forEach(
        runs,
        (run) =>
          dispatch({
            type: "queued-run.cancel",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `cancel-task-queued-run:${run.id}`,
            }),
            threadId: childThreadId,
            runId: run.id,
          }),
        { discard: true },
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
      let superseded = true;
      yield* threadManagement
        .cancelDelegatedTask({
          parentThreadId: scope.thread.threadId,
          taskId,
          command,
          // Runs under the child's lock, and only while the thread still belongs to this task.
          stopDescendants: Effect.fnUntraced(function* (dispatch) {
            superseded = false;
            yield* threadManagement.stopDelegatedTasks({
              threadId: childThreadId,
              commandId,
              reason,
              remoteDispatch: dispatch,
            });
            const child = yield* threadManagement.getThreadRecords(childThreadId, ["runs"]);
            yield* cancelQueued(yield* queuedTaskRuns(child), dispatch);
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
      // Another task's turn ran last. That also describes a follow-up still waiting behind it, whose
      // own turns are bound to it and safe to cancel.
      if (superseded && !isTerminalTaskStatus(current.status)) {
        const { runs } = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"], { runStatuses: ["queued"] })
          .pipe(Effect.mapError(threadManagementFailure));
        yield* cancelQueued(
          runs.filter((run) => run.status === "queued" && run.delegatedTaskId === taskId),
          threadManagement.dispatch,
        ).pipe(Effect.mapError(threadManagementFailure));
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
      if (parentTask?.runId == null || !lifecycleHasActiveWork(decodeDelegatedTaskRow(parentTask)))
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
      // A finished task can still own background work. The child lock protects newer turns.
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
      (yield* queuedTaskRuns(child).pipe(Effect.mapError(threadManagementFailure))).length === 0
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
  });

  return { awaitTask, cancelTask, taskStatus };
};

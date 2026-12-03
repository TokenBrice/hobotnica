import { usageLimitBlockedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  isProviderNativeSubagentThread,
  isDelegatedAppThread,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  isTerminalDelegatedTaskStatus,
  ThreadId,
} from "@hobotnica/contracts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import { delegatedOutputTooLarge, MAX_DELEGATED_RESULT_BYTES } from "../runOutput.ts";
import { hasPendingBackgroundSubagent } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { isActiveRun } from "../CommandPolicy.ts";
import {
  effectiveQuotaPolicy,
  equivalentQuotaDrivers,
  selectQuotaFailoverCandidates,
} from "../QuotaRoutingService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorSubagentThreadReadOnlyError,
} from "./errors.ts";
import {
  type ObservedQuotaFailure,
  type OrchestratorDispatchCommand,
  providerTurnForRun,
} from "./helpers.ts";
import type { OrchestratorServices } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";

export const makeMessageAdmission = (ctx: OrchestratorServices & OrchestratorCore) => {
  const {
    effectOutbox,
    emit,
    eventSink,
    findThread,
    mapDispatchError,
    projectionStore,
    providerSwitchService,
    quotaProviders,
    readCommandProjection,
    runtimePolicy,
    serverSettings,
    sessionHasBackgroundWork,
    stopReachedRun,
    wakeGroups,
  } = ctx;

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & { readonly threadId: ThreadId },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  const limitRecoveryParentIsOpen = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const { relationshipToParent, parentThreadId } = thread.lineage;
    if (relationshipToParent !== "subagent" || parentThreadId === null) return true;
    const parent = yield* findThread(parentThreadId);
    return (
      parent !== null &&
      parent.archivedAt === null &&
      parent.deletedAt === null &&
      parent.settledOverride !== "settled"
    );
  });

  const quotaSwitchCandidates = Effect.fn("Orchestrator.quotaSwitchCandidates")(function* (
    threadId: ThreadId,
    command?: ObservedQuotaFailure & {
      readonly target?: ModelSelection;
    },
  ) {
    if (
      quotaProviders === undefined ||
      (yield* findThread(threadId)) === null ||
      (yield* effectOutbox.draining.pipe(
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      ))
    )
      return null;
    const projection = yield* readCommandProjection(threadId);
    const {
      thread,
      runs,
      attempts,
      turnItems,
      providerThreads,
      providerSessions,
      runtimeRequests,
    } = projection;
    const run = usageLimitBlockedRun(runs, turnItems, null);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const automatic = command?.observedSourceSelection !== undefined;
    if (
      run === null ||
      run.rootNodeId === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled" ||
      isProviderNativeSubagentThread(thread) ||
      (automatic &&
        isDelegatedAppThread(thread) &&
        runs.some(({ startedAt }) => startedAt !== null)) ||
      run.requiredNativeSessionId !== undefined ||
      !modelSelectionsEqual(thread.modelSelection, run.modelSelection) ||
      (command !== undefined && command.expectedRunId !== run.id) ||
      (command?.observedSourceSelection !== undefined &&
        (!modelSelectionsEqual(command.observedSourceSelection, thread.modelSelection) ||
          command.recoveryGeneration !== thread.limitRecovery?.requestId ||
          command.selectionRevision !== thread.quotaSelectionRevision)) ||
      (run.quotaRecovery !== undefined && run.quotaRecovery.nextEligibleSwitchAt > now) ||
      runs.some(isActiveRun) ||
      runs.some(
        (candidate) =>
          candidate.status === "queued" && candidate.usageLimitContinuationOfRunId === run.id,
      ) ||
      runtimeRequests.some((request) => request.status === "pending") ||
      projection.subagents.some(
        (task) => task.origin === "provider_native" && !isTerminalDelegatedTaskStatus(task.status),
      ) ||
      providerThreads.some(
        (providerThread) => (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
      )
    )
      return null;
    if (
      yield* projectionStore
        .hasRunInterruptRequest(threadId, run.id)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })))
    )
      return null;

    const shell = yield* projectionStore
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    if (
      shell === null ||
      (shell.pendingOperatorActionCount ?? 0) > 0 ||
      (yield* effectOutbox
        .hasUnsettledSteer(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
    )
      return null;
    const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
    if (
      attempt?.startedAt != null &&
      attempt.quotaSelectionRevision !== thread.quotaSelectionRevision
    )
      return null;
    if (!(yield* limitRecoveryParentIsOpen(thread))) return null;
    for (const session of providerSessions) {
      if (yield* sessionHasBackgroundWork(session, providerThreads)) return null;
    }
    const resolved = yield* Effect.option(
      runtimePolicy.resolve({ thread, modelSelection: run.modelSelection }),
    );
    if (Option.isNone(resolved)) return null;
    const policy = resolved.value;
    const requiredPolicy = automatic ? attempt?.quotaPolicyAtStart : undefined;
    if (
      automatic &&
      (requiredPolicy === undefined || requiredPolicy !== effectiveQuotaPolicy(policy))
    )
      return null;

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
    );
    const providers = yield* quotaProviders.getProviders;
    const sourceDriver = providerThreads.find(({ id }) => id === run.providerThreadId)?.driver;
    if (
      requiredPolicy !== undefined &&
      (sourceDriver !==
        providers.find(({ instanceId }) => instanceId === run.providerInstanceId)?.driver ||
        (sourceDriver === "claudeAgent" &&
          providerTurnForRun(projection, run)?.quotaPolicyConfirmed !== true))
    )
      return null;
    const candidates = yield* selectQuotaFailoverCandidates({
      sourceSelection: run.modelSelection,
      effectivePolicy: policy,
      settings,
      providers,
      projectId: thread.projectId,
      purpose: automatic ? "automatic" : "manual",
      visitedSelections: run.quotaRecovery?.visitedSelections ?? [],
      visitedBuckets: new Set(run.quotaRecovery?.visitedBuckets),
      now,
      runtimeModeAvailable: (instanceId) =>
        policy.cwd === null
          ? Effect.succeed(false)
          : quotaProviders
              .runtimeModeLimits({
                instanceId,
                scanCwd: policy.cwd,
              })
              .pipe(
                Effect.map(
                  (limits) =>
                    limits !== null && !limits.some(({ mode }) => mode === policy.runtimeMode),
                ),
              ),
    });
    const eligible = [];
    for (const candidate of candidates) {
      if (
        command?.target !== undefined &&
        !modelSelectionsEqual(command.target, candidate.selection)
      )
        continue;
      const targetPolicy = yield* Effect.option(
        runtimePolicy.resolve({ thread, modelSelection: candidate.selection }),
      );
      if (Option.isNone(targetPolicy) || targetPolicy.value.cwd !== policy.cwd) continue;
      if (requiredPolicy !== undefined) {
        const targetDriver = providers.find(
          ({ instanceId }) => instanceId === candidate.selection.instanceId,
        )?.driver;
        if (
          !equivalentQuotaDrivers(sourceDriver, targetDriver, policy) ||
          effectiveQuotaPolicy(targetPolicy.value) !== requiredPolicy
        )
          continue;
      }
      const plan = yield* Effect.option(
        providerSwitchService.plan({
          projection: {
            ...projection,
            thread: { ...thread, activeProviderThreadId: run.providerThreadId },
          },
          targetModelSelection: candidate.selection,
        }),
      );
      if (Option.isSome(plan) && plan.value.transition.type !== "reject") eligible.push(candidate);
    }
    return { run, now, requiredPolicy, eligible };
  });

  const hasOutstandingDelegationBarrier = Effect.fn("Orchestrator.hasOutstandingDelegationBarrier")(
    function* (threadId: ThreadId) {
      const group = yield* wakeGroups.hasOutstandingWakeGroup(threadId);
      const wave = yield* eventSink.waves?.hasOutstanding(threadId) ?? Effect.succeed(false);
      return group || wave;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  // A person messaging a delegated child takes it over: its later runs are interactive. Runs
  // already queued or running keep their own binding, and the turn-start session check replaces
  // a read-only session before the first interactive turn.
  const releaseDelegatedBinding = Effect.fn("Orchestrator.releaseDelegatedBinding")(function* (
    command: Extract<OrchestratorDispatchCommand, { readonly type: "message.dispatch" }>,
    thread: OrchestrationV2AppThread,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const now = yield* DateTime.now;
    const {
      workspaceAccess: _workspaceAccess,
      delegatedAdmissionLimit: _delegatedAdmissionLimit,
      ...interactive
    } = thread;
    const released: OrchestrationV2AppThread = { ...interactive, updatedAt: now };
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      providerInstanceId: released.providerInstanceId,
      occurredAt: now,
      payload: released,
    });
    return released;
  });

  // A native background subagent keeps working, and delegating, after the latest run settles.
  const backgroundSubagentOutlivesRun = (run: OrchestrationV2Run) =>
    projectionStore.getThreadShell(run.threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.archivedAt === null &&
          shell.activeRunId === null &&
          shell.latestRunId === run.id &&
          hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, run.providerInstanceId),
      ),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
      ),
    );

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"])
      .pipe(mapDispatchError(command));
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run?.outputSchema === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not asked for a result.`,
      });
    }
    // The service picks the active run, but the run can end before this command is its turn. A
    // turn that completed without its result still owes it, and a later turn may give it.
    const owes =
      run.delegatedTaskId === undefined && run.status === "completed" && run.output === undefined;
    if (run.delegatedTaskId !== undefined && delegatedOutputTooLarge(command.value)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `The delegated result exceeds ${MAX_DELEGATED_RESULT_BYTES} UTF-8 bytes.`,
      });
    }
    if (!isActiveRun(run) && !owes) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is ${run.status} and takes no result.`,
      });
    }
    // A stopped run stays active until its provider settles; what it submits then is not kept.
    if (yield* stopReachedRun(command, command.threadId, run.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was stopped and takes no result.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "run.output-submitted",
      threadId: command.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        runId: run.id,
        output: { value: command.value, submittedAt: DateTime.formatIso(now) },
      },
    });
  });

  return {
    refuseNativeSubagentMessage,
    limitRecoveryParentIsOpen,
    quotaSwitchCandidates,
    hasOutstandingDelegationBarrier,
    releaseDelegatedBinding,
    backgroundSubagentOutlivesRun,
    dispatchRunOutputSubmit,
  };
};

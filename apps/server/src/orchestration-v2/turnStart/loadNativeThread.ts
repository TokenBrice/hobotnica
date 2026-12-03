import { classifyCodexManagedError } from "../../provider/CodexManagedErrors.ts";
import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isDeliveredProviderTurn,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as EventSink from "../EventSink.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import { canForkBusySourceNatively, isActiveRun } from "../CommandPolicy.ts";
import { deliverContextHandoffs } from "../ContextHandoffDelivery.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProjectionStore from "../ProjectionStore.ts";
import type * as ProviderSessionManager from "../ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  makeProviderFailure,
} from "@hobotnica/provider-core/server/failure";
import type * as TurnItemPositionStore from "../TurnItemPositionStore.ts";
import {
  ProviderTurnStartError,
  startFailureMessage,
  type makeAttempt,
  type TurnStartProjection,
} from "./attempt.ts";
import type { HandoffHistory } from "./handoffHistory.ts";
import type { OrchestrationV2ContextTransfer } from "@hobotnica/contracts";

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.providerThreadId !== providerThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.providerTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.providerThreadId === providerThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

export const CUT_TURN_SETTLED = "cut-turn-settled" as const;

/**
 * The previous run's cancelled or interrupted turn when no adapter said whether it kept the
 * request. A Stop settles a cancelled turn as it ends; a restart cancels the turn with no adapter
 * left to tell, and an interrupted turn the adapter only remembered in memory is lost with its session.
 */
function unsettledStoppedProviderTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
) {
  const previous = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.ordinal < run.ordinal &&
      candidate.providerThreadId === providerThread.id &&
      candidate.startedAt !== null &&
      (latest === undefined || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    undefined,
  );
  if (
    (previous?.status !== "cancelled" && previous?.status !== "interrupted") ||
    previous.activeAttemptId === null
  )
    return undefined;
  const turn = projection.providerTurns.findLast(
    (candidate) =>
      candidate.runAttemptId === previous.activeAttemptId &&
      candidate.providerThreadId === providerThread.id,
  );
  const nativeTurnId = turn?.nativeTurnRef?.nativeId;
  if (
    turn === undefined ||
    nativeTurnId == null ||
    (turn.status !== "cancelled" && turn.status !== "interrupted") ||
    turn.promptDropped === true ||
    (turn.nativeThreadRef !== undefined &&
      turn.nativeThreadRef.nativeId !== providerThread.nativeThreadRef?.nativeId)
  )
    return undefined;
  return { run: previous, turn, nativeTurnId };
}
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >,
  providerThread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    (projection.thread.forkedFrom?.type === "run" && projection.thread.lineage.sideChat !== true) ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

export const openNativeSession = Effect.fnUntraced(function* ({
  eventSink,
  idAllocator,
  providerSessions,
  settleRunBeforeStart,
  willRetry,
  projection,
  run,
  rootNode,
  attempt,
  providerThread,
  settleStartFailure,
  providerSessionId,
  isCurrentAttemptInStatus,
  isMaintenance,
  resolvedRuntimePolicy,
}: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly settleRunBeforeStart: ReturnType<typeof makeAttempt>["settleRunBeforeStart"];
  readonly willRetry: boolean | undefined;
  readonly projection: TurnStartProjection;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly settleStartFailure: ReturnType<ReturnType<typeof makeAttempt>["makeSettleStartFailure"]>;
  readonly providerSessionId: NonNullable<OrchestrationV2ProviderThread["providerSessionId"]>;
  readonly isCurrentAttemptInStatus: ReturnType<
    ReturnType<typeof makeAttempt>["makeRunControls"]
  >["isCurrentAttemptInStatus"];
  readonly isMaintenance: boolean;
  readonly resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}) {
  const existingSessionProjection = projection.providerSessions.find(
    (candidate) => candidate.id === providerSessionId,
  );
  // A run that ended without completing can leave its provider turn projected as
  // running when the agent ignored Stop or an interrupt timed out. Every attempt
  // of such a run owns a possible abandoned turn, including attempts a steering
  // restart superseded, and the session cannot be reused until those turns stop.
  const abandonedTurns = abandonedProviderTurns(projection, run, providerThread.id);
  const abandonedTurn = abandonedTurns.at(-1)?.turn;
  let providerTurns = projection.providerTurns;
  if (abandonedTurn !== undefined) {
    const liveSession = yield* providerSessions.get(providerSessionId);
    if (Option.isSome(liveSession)) {
      // The run already ended without stopping its provider — a failed start, an
      // ignored Stop, or an interrupt that never confirmed. Recover that exact
      // turn before reusing its native conversation.
      const recovered = yield* Effect.result(
        liveSession.value.interruptTurn({
          providerThread,
          providerTurnId: abandonedTurn.id,
          requestRuntimeRestart: true,
        }),
      );
      if (recovered._tag === "Failure") {
        if (willRetry === true) return yield* recovered.failure;
        yield* settleStartFailure({
          signal: "provider-turn-recovery-failure",
          title: "Provider turn recovery failed",
          error: recovered.failure,
        });
        return;
      }
    }
    const completedAt = yield* DateTime.now;
    const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
      Effect.gen(function* () {
        return {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-turn.updated" as const,
          threadId: projection.thread.id,
          runId: abandonedRun.id,
          nodeId: turn.nodeId,
          providerInstanceId: abandonedRun.providerInstanceId,
          occurredAt: completedAt,
          payload: { ...turn, status: "interrupted" as const, completedAt },
        };
      }),
    );
    const repaired = yield* eventSink.writeIfRunCurrent({
      threadId: projection.thread.id,
      runId: run.id,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      events: repairEvents,
    });
    if (!repaired.committed) return;
    const repairedTurns = new Map(repairEvents.map((event) => [event.payload.id, event.payload]));
    providerTurns = providerTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
  }
  const requiredSessionId = run.requiredNativeSessionId;
  const skipMaintenance = Effect.fn("ProviderTurnStartService.skipMaintenance")(function* (
    signal: string,
    message: string,
  ) {
    yield* settleRunBeforeStart({
      run,
      rootNode,
      attempt,
      turnItems: projection.turnItems,
      signal,
      status: "failed",
      now: yield* DateTime.now,
      providerInstanceId: run.providerInstanceId,
      itemProviderThreadId: providerThread.id,
      item: {
        type: "error",
        title: "Idle compaction skipped",
        failure: makeProviderFailure({
          class: "provider_error",
          message,
          code: "expired_before_dispatch",
          retryable: false,
        }),
      },
    });
  });
  const failRequiredSession = (detail: string) =>
    isMaintenance
      ? skipMaintenance("required-native-session-unavailable", detail)
      : settleStartFailure({
          signal: "required-native-session-unavailable",
          title: "Delegated continuation could not reopen its session",
          error: new ProviderAdapter.ProviderAdapterProtocolError({
            driver: providerThread.driver,
            detail,
          }),
        });
  if (
    run.maintenanceExpiresAt !== undefined &&
    DateTime.toEpochMillis(yield* DateTime.now) >= Date.parse(run.maintenanceExpiresAt)
  ) {
    yield* skipMaintenance(
      "maintenance-expired-before-start",
      "The prompt cache expired before idle compaction could start.",
    );
    return;
  }
  if (
    requiredSessionId !== undefined &&
    providerThread.nativeThreadRef?.nativeId !== requiredSessionId
  ) {
    yield* failRequiredSession("The original native session reference is unavailable.");
    return;
  }
  const brokenNativeThread = requiredSessionId === undefined && providerThread.status === "error";
  // Opened without the broken native id, a session that was not live starts fresh.
  const opensFreshSession =
    brokenNativeThread &&
    providerThread.nativeThreadRef !== null &&
    !(yield* providerSessions.isLive(providerSessionId));
  const sessionResult = yield* Effect.result(
    providerSessions.open({
      threadId: projection.thread.id,
      providerSessionId,
      modelSelection: run.modelSelection,
      runtimePolicy: resolvedRuntimePolicy,
      ...(existingSessionProjection === undefined
        ? {}
        : { resumeFromSession: existingSessionProjection }),
      ...(providerThread.nativeThreadRef?.nativeId == null || brokenNativeThread
        ? {}
        : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
      ...(requiredSessionId === undefined ? {} : { requireInitialNativeThread: true }),
      ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
        ? {}
        : {
            initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
          }),
    }),
  );
  if (sessionResult._tag === "Failure") {
    const failure = sessionResult.failure;
    const requiresSignIn =
      "cause" in failure &&
      isProviderAdapterOpenSessionError(failure.cause) &&
      failure.cause.requiresSignIn === true;
    if (willRetry === true && !requiresSignIn) return yield* failure;
    yield* settleStartFailure({
      signal: "provider-session-open-failure",
      title: "Provider session failed to open",
      error: sessionResult.failure,
    });
    return;
  }
  const session = sessionResult.success;
  if (!(yield* isCurrentAttemptInStatus("starting"))) return;
  const cutTurn = unsettledStoppedProviderTurn(
    { runs: projection.runs, providerTurns },
    run,
    providerThread,
  );
  if (
    cutTurn !== undefined &&
    session.nativeTurnKept !== undefined &&
    !(yield* (
      session
        .nativeTurnKept({ providerThread, nativeTurnId: cutTurn.nativeTurnId })
        // As when the turn ends: an unknown answer resends the request rather than losing it.
        .pipe(Effect.orElseSucceed(() => false))
    ))
  ) {
    // Settle it as a Stop would: mark the request dropped and take back its inline context, so
    // this turn resends both. Starting again reads the settled state.
    const occurredAt = yield* DateTime.now;
    const allocateEventId = () => idAllocator.allocate.event({ threadId: projection.thread.id });
    // Its attempt starts before it delivers anything, so later inline deliveries are its own,
    // including handoffs carried from an earlier run that they still target.
    const cutStartedAt =
      projection.attempts.find((candidate) => candidate.id === cutTurn.run.activeAttemptId)
        ?.startedAt ?? cutTurn.run.startedAt;
    const settled = yield* eventSink.writeIfRunCurrent({
      threadId: projection.thread.id,
      runId: run.id,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      events: [
        {
          id: yield* allocateEventId(),
          type: "provider-turn.updated" as const,
          threadId: projection.thread.id,
          runId: cutTurn.run.id,
          nodeId: cutTurn.turn.nodeId,
          providerInstanceId: cutTurn.run.providerInstanceId,
          occurredAt,
          payload: { ...cutTurn.turn, promptDropped: true as const },
        },
        ...(yield* Effect.forEach(
          projection.contextHandoffs.filter(
            (handoff) =>
              handoff.delivery?.status === "inline" &&
              handoff.delivery.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
              (handoff.targetRunId === cutTurn.run.id ||
                (cutStartedAt !== null &&
                  DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
          ),
          ({ delivery: _delivery, ...handoff }) =>
            Effect.map(allocateEventId(), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: cutTurn.run.id,
              providerInstanceId: cutTurn.run.providerInstanceId,
              occurredAt,
              payload: { ...handoff, updatedAt: occurredAt },
            })),
        )),
      ],
    });
    if (!settled.committed) return;
    return CUT_TURN_SETTLED;
  }
  const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
    load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterV2Error>,
  ) {
    const loaded = yield* Effect.result(load);
    if (loaded._tag === "Success") return loaded.success;
    if (willRetry === true && !outcomeUnknown(loaded.failure)) {
      return yield* loaded.failure;
    }
    yield* settleStartFailure({
      signal: "provider-thread-load-failure",
      title: "Provider turn failed to start",
      error: loaded.failure,
    });
    return undefined;
  });

  return {
    session,
    requiredSessionId,
    skipMaintenance,
    failRequiredSession,
    opensFreshSession,
    loadFromProvider,
  };
});

export const loadNativeThread = Effect.fnUntraced(function* ({
  eventSink,
  contextHandoffService,
  idAllocator,
  projectionStore,
  providerSessions,
  turnItemPositions,
  willRetry,
  threadId,
  projection,
  run,
  rootNode,
  attempt,
  providerThread,
  delegatedTransfer,
  previousDelegatedHandoff,
  handoffs,
  nativeForkTransfer,
  providerMessage,
  settleStartFailure,
  providerSessionId,
  isCurrentAttemptInStatus,
  isMaintenance,
  resolvedRuntimePolicy,
  opened,
  history,
}: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly contextHandoffService: ContextHandoffService.ContextHandoffServiceV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly turnItemPositions: TurnItemPositionStore.TurnItemPositionStoreV2["Service"];
  readonly willRetry: boolean | undefined;
  readonly threadId: ThreadId;
  readonly projection: TurnStartProjection;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly delegatedTransfer: ReturnType<typeof ContextHandoffService.pendingDelegatedFork>;
  readonly previousDelegatedHandoff: OrchestrationV2ContextHandoff | undefined;
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly nativeForkTransfer: OrchestrationV2ContextTransfer | undefined;
  readonly providerMessage: TurnStartProjection["messages"][number];
  readonly settleStartFailure: ReturnType<ReturnType<typeof makeAttempt>["makeSettleStartFailure"]>;
  readonly providerSessionId: NonNullable<OrchestrationV2ProviderThread["providerSessionId"]>;
  readonly isCurrentAttemptInStatus: ReturnType<
    ReturnType<typeof makeAttempt>["makeRunControls"]
  >["isCurrentAttemptInStatus"];
  readonly isMaintenance: boolean;
  readonly resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly opened: Exclude<
    Effect.Success<ReturnType<typeof openNativeSession>>,
    typeof CUT_TURN_SETTLED | undefined
  >;
  readonly history: HandoffHistory;
}) {
  const {
    session,
    requiredSessionId,
    skipMaintenance,
    failRequiredSession,
    opensFreshSession,
    loadFromProvider,
  } = opened;
  const {
    slashCommand,
    handoffContextForThread,
    prepareRetryHandoff,
    recoveryHandoff,
    withRecoveryHandoff,
  } = history;

  const runId = run.id;
  let effectiveHandoffs = handoffs;
  let resumeFellBack = false;
  let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
  let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
  let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
  let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
  const loadedProviderThread = yield* Effect.gen(function* () {
    if (nativeForkTransfer !== undefined && requiredSessionId === undefined) {
      let sourceProjection = yield* projectionStore.getThreadRecords(
        nativeForkTransfer.sourceThreadId,
        ["runs", "providerThreads", "attempts", "providerTurns"],
      );
      const sourceRun = sourceProjection.runs.find(
        (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
      );
      const sourceProviderThread = sourceProjection.providerThreads.find(
        (candidate) => candidate.id === sourceRun?.providerThreadId,
      );
      const sourceAttempt = sourceProjection.attempts.find(
        (candidate) => candidate.id === sourceRun?.activeAttemptId,
      );
      const sourceProviderTurn =
        latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
        sourceProjection.providerTurns.find(
          (candidate) => candidate.id === sourceAttempt?.providerTurnId,
        );
      if (sourceRun === undefined || sourceProviderThread === undefined) {
        return yield* new ProviderTurnStartError({
          runId: run.id,
          cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
        });
      }
      // The source may have started a turn after dispatch planned this fork.
      const sourceBusy = sourceProjection.runs.some(
        (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
      );
      let nativeForkFailure: string | undefined;
      if (
        (sourceRun.status === "completed" || sourceRun.status === "waiting") &&
        (!sourceBusy ||
          canForkBusySourceNatively(
            session.providerSession.capabilities,
            sourceProviderTurn?.nativeTurnRef != null,
          ))
      ) {
        // Rolled-back turns are no longer in the source conversation, so they cannot bound a fork.
        const rolledBackAttemptIds = new Set(
          sourceProjection.attempts
            .filter((attempt) =>
              sourceProjection.runs.some(
                (candidate) => candidate.id === attempt.runId && candidate.status === "rolled_back",
              ),
            )
            .map((attempt) => attempt.id),
        );
        const forked = yield* Effect.result(
          session.forkThread({
            sourceProviderThread,
            sourceProviderTurns: sourceProjection.providerTurns.filter(
              (turn) => turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId),
            ),
            targetThreadId: projection.thread.id,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            ...(sourceProviderTurn === undefined ? {} : { providerTurnId: sourceProviderTurn.id }),
          }),
        );
        if (forked._tag === "Success") return forked.success;
        if (willRetry === true) return yield* forked.failure;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
        yield* Effect.logWarning("Starting a native fork in a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          sourceProviderThreadId: sourceProviderThread.id,
          runId,
          errorTag: forked.failure._tag,
        });
        nativeForkFailure = makeProviderFailure({
          cause: forked.failure,
          message: startFailureMessage(forked.failure),
          class: "provider_error",
        }).message;
        sourceProjection = {
          ...sourceProjection,
          ...(yield* projectionStore.getThreadRecords(nativeForkTransfer.sourceThreadId, [
            "runs",
            "attempts",
          ])),
        };
      }
      const nativeForkFailed = nativeForkFailure !== undefined;
      const sourceItems = yield* ContextHandoffService.readForkHistoryItems(
        projectionStore,
        sourceProjection,
        sourceRun,
        projection.thread,
      );
      const createdAt = yield* DateTime.now;
      const handoff = yield* contextHandoffService.prepareProviderHandoff({
        threadId: projection.thread.id,
        targetRunId: run.id,
        transferId: nativeForkTransfer.id,
        fromProviderThreadIds: [sourceProviderThread.id],
        toProviderThreadId: providerThread.id,
        fromProviderInstanceId: sourceRun.providerInstanceId,
        toProviderInstanceId: run.providerInstanceId,
        coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
          sourceProjection,
          sourceItems,
        ),
        strategy: "full_thread_summary",
        items: sourceItems,
        runs: sourceProjection.runs,
        createdAt,
      });
      const loaded = yield* loadFromProvider(
        session.ensureThread({
          threadId: projection.thread.id,
          title: projection.thread.title,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          providerSessionId,
          existingProviderThread: nativeForkFailed
            ? { ...providerThread, nativeThreadRef: null, forkedFrom: null }
            : { ...providerThread, forkedFrom: null },
          // The failed fork may have left the adapter's session half-switched.
          ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
        }),
      );
      if (loaded === undefined) return undefined;
      portableForkFallback = handoff;
      effectiveHandoffs = [handoff, ...effectiveHandoffs];
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-handoff.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: handoff,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-transfer.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: {
              ...nativeForkTransfer,
              targetProviderInstanceId: run.providerInstanceId,
              status: "resolved_portable",
              resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
              error: null,
              updatedAt: createdAt,
            },
          },
          ...(nativeForkFailure === undefined
            ? []
            : [
                {
                  id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                  type: "turn-item.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: createdAt,
                  payload: {
                    id: idAllocator.derive.runSignalTurnItem({
                      runId,
                      signal: "native-fork-fallback",
                    }),
                    threadId: projection.thread.id,
                    runId,
                    nodeId: rootNode.id,
                    providerThreadId: providerThread.id,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal:
                      Math.max(
                        0,
                        ...projection.turnItems
                          .filter((item) => item.runId === runId)
                          .map((item) => item.ordinal),
                      ) + 1,
                    status: "completed" as const,
                    title: "Native fork failed",
                    startedAt: createdAt,
                    completedAt: createdAt,
                    updatedAt: createdAt,
                    type: "system_notice" as const,
                    message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                  },
                },
              ]),
        ],
      });
      return loaded;
    }
    // A thread whose native handle was dropped after it accepted turns (an upgrade reset a
    // diverged session) starts fresh with the recovered transcript, like a failed resume.
    const nativeHistoryReset =
      providerThread.nativeThreadRef === null &&
      projection.providerTurns.some(
        (turn) => turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn),
      );
    if (providerThread.nativeThreadRef === null && !nativeHistoryReset) {
      // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
      return yield* loadFromProvider(
        session.ensureThread({
          threadId: projection.thread.id,
          title: projection.thread.title,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          providerSessionId,
          existingProviderThread: providerThread,
        }),
      );
    }
    const uncertainDelivery = projection.contextHandoffs.some(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
        (handoff.delivery?.status === "pending" ||
          (handoff === previousDelegatedHandoff && handoff.delivery !== undefined)),
    );
    const rejectedHistory = yield* Effect.gen(function* () {
      if (session.driver !== "codex") return false;
      const acceptedAttemptIds = new Set(
        projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
      );
      const previous = projection.runs.findLast(
        (source) =>
          source.providerThreadId === providerThread.id &&
          source.ordinal < run.ordinal &&
          source.activeAttemptId !== null &&
          acceptedAttemptIds.has(source.activeAttemptId),
      );
      if (
        previous === undefined ||
        (previous.status !== "failed" &&
          previous.status !== "interrupted" &&
          previous.status !== "cancelled")
      )
        return false;
      const previousAttempt = projection.attempts.find(
        (source) => source.id === previous.activeAttemptId,
      );
      if (previousAttempt === undefined) return false;
      if (previousAttempt.nativeThreadId !== undefined) {
        if (previousAttempt.nativeThreadId !== providerThread.nativeThreadRef?.nativeId)
          return false;
      } else if (
        projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.strategy === "full_thread_summary" &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.coveredRunOrdinals.to >= previous.ordinal,
        )
      )
        return false;
      // The native resume RPC can succeed while persisted input still rejects every turn.
      return (yield* projectionStore.getTurnStartHistory(threadId, [previous.id])).some(
        (item) =>
          item.type === "error" &&
          item.nodeId === previous.rootNodeId &&
          (item.failure.code === "invalid_encrypted_content" ||
            classifyCodexManagedError(item.failure.message)?.code === "invalid_encrypted_content"),
      );
    });
    // A fresh session would orphan background work still running on the native thread.
    const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
      session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
      session.hasPendingBackgroundWork ??
      Effect.succeed(false);
    const failForPendingWork = loadFromProvider(
      Effect.fail(
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: session.driver,
          threadId: projection.thread.id,
          providerThreadId: providerThread.id,
          runId,
          cause: new ContextHandoffBackgroundWorkError(),
        }),
      ),
    );
    if (rejectedHistory && (yield* hasPendingWork(providerThread))) {
      return yield* failForPendingWork;
    }
    // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
    const nativeSessionLacksKeptTurns =
      !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
      nativeSessionMissesKeptTurns(projection, providerThread, run);
    // Dispatch prepares no import handoff for a session import: its history is in the native session.
    const importedNativeSession =
      projection.thread.historyOrigin === "v1_import" &&
      !projection.providerTurns.some(
        (turn) => turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn),
      ) &&
      !projection.contextHandoffs.some(
        (handoff) =>
          handoff.toProviderThreadId === providerThread.id && handoff.strategy === "manual_context",
      );
    const resumed = yield* Effect.result(
      nativeHistoryReset || uncertainDelivery || nativeSessionLacksKeptTurns || rejectedHistory
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: projection.thread.id,
              providerThreadId: providerThread.id,
              runId,
              cause: nativeHistoryReset
                ? "Native session was reset"
                : uncertainDelivery
                  ? "Uncertain native history injection"
                  : nativeSessionLacksKeptTurns
                    ? "Native session holds none of the kept conversation"
                    : "Rejected native history",
            }),
          )
        : session.resumeThread({
            providerThread,
            threadId: projection.thread.id,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            importedNativeSession,
            ...(requiredSessionId === undefined ? {} : { requireExistingNativeThread: true }),
          }),
    );
    if (resumed._tag === "Success") {
      const context = handoffContextForThread(resumed.success);
      resumedHandoffContext = context;
      resumedRetryHandoff = yield* prepareRetryHandoff(context, resumeFellBack);
      const fits = yield* deliverContextHandoffs({
        handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
        providerThread: { ...resumed.success, id: providerThread.id },
        budget: context.budget([
          ...providerMessage.attachments,
          ...resumedRetryHandoff.attachments.filter(
            (missed) => !providerMessage.attachments.some((current) => current.id === missed.id),
          ),
        ]),
        deferInline: slashCommand,
        alreadyDeliveredItemIds: context.deliveredItemIds,
        persist: () => Effect.void,
      }).pipe(
        Effect.as(true),
        Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
      );
      if (fits) return resumed.success;
      if (requiredSessionId !== undefined) {
        yield* failRequiredSession(
          "The continuation exceeds the original session's context budget.",
        );
        return undefined;
      }
      const freshThread = { ...resumed.success, nativeThreadRef: null };
      const freshContext = handoffContextForThread(freshThread);
      const { handoff } = yield* recoveryHandoff;
      const fitsFresh = yield* deliverContextHandoffs({
        handoffs: withRecoveryHandoff(effectiveHandoffs, handoff),
        providerThread: freshThread,
        budget: freshContext.budget(),
        alreadyDeliveredItemIds: freshContext.deliveredItemIds,
        persist: () => Effect.void,
      }).pipe(
        Effect.as(true),
        Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
      );
      if (!fitsFresh) return resumed.success;
      if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
    }
    resumedHandoffContext = undefined;
    resumedRetryHandoff = undefined;
    if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
    // Another client is still writing to the native thread, or the provider may have
    // resumed it without answering. A fresh session would split the conversation.
    if (
      resumed._tag === "Failure" &&
      (requiredSessionId !== undefined ||
        resumed.failure._tag === "ProviderAdapterThreadInUseError" ||
        outcomeUnknown(resumed.failure))
    ) {
      if (isMaintenance) {
        yield* skipMaintenance(
          "maintenance-resume-unavailable",
          "The original native session could not be resumed for idle compaction.",
        );
        return undefined;
      }
      return yield* loadFromProvider(Effect.fail(resumed.failure));
    }

    yield* Effect.logWarning("Recovering provider context in a fresh native session", {
      driver: session.driver,
      providerThreadId: providerThread.id,
      runId,
      reason: nativeHistoryReset
        ? "native_session_reset"
        : uncertainDelivery
          ? "uncertain_history_delivery"
          : nativeSessionLacksKeptTurns
            ? "native_session_lacks_kept_turns"
            : rejectedHistory
              ? "rejected_native_history"
              : resumed._tag === "Success"
                ? "handoff_budget_exhausted"
                : "resume_failed",
      errorTag: resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
    });
    const replacement = yield* loadFromProvider(
      session.ensureThread({
        threadId: projection.thread.id,
        title: projection.thread.title,
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        providerSessionId,
        // Clear the native ref to force a fresh session while preserving row identity.
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
        // A fresh session that never loaded the broken history needs no replacement.
        ...(opensFreshSession && resumed._tag === "Failure" ? {} : { forceNewNativeThread: true }),
      }),
    );
    if (replacement === undefined) return undefined;
    if (
      replacement.nativeThreadRef?.nativeId != null &&
      replacement.nativeThreadRef.driver === providerThread.nativeThreadRef?.driver &&
      replacement.nativeThreadRef.nativeId === providerThread.nativeThreadRef.nativeId
    ) {
      // Never retried. Forget the load first, or the next turn would skip resume and start on
      // the reused session without this error or the recovery handoff.
      yield* providerSessions.forgetLoadedProviderThread({
        providerSessionId: session.providerSessionId,
        threadId: projection.thread.id,
        providerThread: replacement,
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
      yield* settleStartFailure({
        signal: "provider-thread-load-failure",
        title: "Provider turn failed to start",
        error: new ProviderAdapter.ProviderAdapterProtocolError({
          driver: session.driver,
          detail:
            "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
        }),
      });
      return undefined;
    }
    if (delegatedTransfer !== undefined) return replacement;
    const { handoff, transferId, createdAt } = yield* recoveryHandoff;
    const previousRun = projection.runs.findLast(
      (candidate) =>
        candidate.providerThreadId === providerThread.id &&
        candidate.ordinal < run.ordinal &&
        candidate.startedAt !== null,
    );
    // Stable per run so a retried start reuses the reserved run-start position.
    const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
      runId,
      signal: "resume-fallback-handoff",
    });
    const handoffTurnItem: OrchestrationV2TurnItem = {
      id: handoffTurnItemId,
      threadId: projection.thread.id,
      runId,
      nodeId: rootNode.id,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      // The summary is delivered ahead of this run's own handoffs and message.
      ordinal: yield* turnItemPositions.allocate({
        threadId: projection.thread.id,
        turnItemId: handoffTurnItemId,
        runId,
        runOrdinal: run.ordinal,
        placement: "run_start",
      }),
      status: "completed",
      title: "Recovered context",
      startedAt: createdAt,
      completedAt: createdAt,
      updatedAt: createdAt,
      type: "handoff",
      contextHandoffId: handoff.id,
      fromProviderThreadIds: handoff.fromProviderThreadIds,
      toProviderThreadId: handoff.toProviderThreadId,
      fromProviderInstanceIds: [providerThread.providerInstanceId],
      toProviderInstanceId: run.providerInstanceId,
      fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
      toModel: run.modelSelection.model,
      strategy: handoff.strategy,
      summary: handoff.summaryText,
    };
    const replacementWrite = yield* eventSink.writeIfRunCurrent({
      threadId: projection.thread.id,
      runId: run.id,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "context-handoff.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: createdAt,
          payload: handoff,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "context-transfer.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: createdAt,
          payload: {
            id: transferId,
            type: "provider_handoff",
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            sourcePoint: { threadId: projection.thread.id },
            basePoint: null,
            sourceProviderInstanceId: providerThread.providerInstanceId,
            targetProviderInstanceId: run.providerInstanceId,
            targetRunId: run.id,
            status: "resolved_portable",
            resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
            createdBy: "system",
            error: null,
            createdAt,
            updatedAt: createdAt,
            consumedAt: null,
          },
        },
      ],
    });
    if (!replacementWrite.committed) return undefined;
    effectiveHandoffs = withRecoveryHandoff(effectiveHandoffs, handoff);
    resumeFellBack = true;
    recoveryTurnItem = handoffTurnItem;
    return replacement;
  });
  if (loadedProviderThread === undefined) return;
  if (
    requiredSessionId !== undefined &&
    loadedProviderThread.nativeThreadRef?.nativeId !== requiredSessionId
  ) {
    yield* failRequiredSession("The provider did not reopen the original native session.");
    return;
  }
  if (!(yield* isCurrentAttemptInStatus("starting"))) {
    return;
  }

  return {
    loadedProviderThread,
    effectiveHandoffs,
    resumeFellBack,
    resumedHandoffContext,
    resumedRetryHandoff,
    portableForkFallback,
    recoveryTurnItem,
  };
});

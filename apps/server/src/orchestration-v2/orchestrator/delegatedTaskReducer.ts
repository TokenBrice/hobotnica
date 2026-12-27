import type { DelegatedTaskPause, OrchestrationV2Subagent, RunId } from "@hobotnica/contracts";
import { decodeDelegatedTaskLifecycle } from "@hobotnica/shared/delegatedTaskLifecycle";

type Decoded = ReturnType<typeof decodeDelegatedTaskLifecycle<RunId, DelegatedTaskPause>>;
type Known = Exclude<Decoded, { _tag: "Unrecognized" }>;
type Lifecycle =
  | Known
  | (Extract<Decoded, { _tag: "Unrecognized" }> & { readonly raw: OrchestrationV2Subagent });
type ActiveStatus = Extract<Known, { _tag: "Active" }>["status"];
type Outcome = Extract<Known, { _tag: "Settled" }>["outcome"];
type Delivery = Known["delivery"];

export const MAX_DELEGATED_TASK_CONTINUATIONS = 3;
const MAX_AUTO_CONTINUATIONS = 2;

export function decodeDelegatedTaskRow(row: OrchestrationV2Subagent): Lifecycle {
  const lifecycle = decodeDelegatedTaskLifecycle(row);
  return lifecycle._tag === "Unrecognized" ? { ...lifecycle, raw: row } : lifecycle;
}

export function lifecycleHasActiveWork(lifecycle: Decoded): boolean {
  return lifecycle._tag === "Paused" || ("status" in lifecycle && lifecycle.status !== "idle");
}

export function lifecycleHasSettledResult(lifecycle: Decoded): boolean {
  return lifecycle._tag === "Settled" && lifecycle.outcome !== "rolled_back";
}

export function lifecycleBlocksRestart(
  lifecycle: Lifecycle,
  input: {
    readonly ownsRun: boolean;
    readonly sourceRunId: RunId;
    readonly timeoutClaimed: boolean;
  },
): boolean {
  if (!input.ownsRun) return false;
  if (input.timeoutClaimed) return true;
  if (lifecycle._tag === "Unrecognized") {
    const { status, workState, cancelledRunId, cancellationReason, result } = lifecycle.raw;
    return (
      workState === "paused" ||
      cancelledRunId === input.sourceRunId ||
      (cancellationReason === "execution_timeout" && (status === "cancelled" || result === null))
    );
  }
  return (
    lifecycle._tag === "Paused" ||
    lifecycle._tag === "StoppingForTimeout" ||
    (lifecycle._tag === "Cancelling" &&
      (lifecycle.wasPaused || lifecycle.cancelledRunId === input.sourceRunId)) ||
    (lifecycle._tag === "Settled" && lifecycle.cancelledRunId === input.sourceRunId)
  );
}

type ChildProgress = "working" | "waiting_for_children" | "result_available";
type ProvisionalResult = "pause_or_timeout" | "workspace" | "restart" | "structured_result";

export function deriveDelegatedTaskPhase(input: {
  readonly durable: Decoded;
  readonly timeoutClaim: boolean;
  readonly child: ChildProgress;
  readonly waveStatus: "running" | "stopping" | "settled" | undefined;
  readonly hasExecutionTimeout: boolean;
  readonly turnLimitReached: boolean;
  readonly undeliveredCapContinuation: boolean;
  readonly restartPending: boolean;
  readonly expectsWorkspaceArtifact: boolean;
  readonly waitingForStructuredResult: boolean;
}) {
  const { durable, child } = input;
  const phase =
    durable._tag === "Unrecognized"
      ? "Active"
      : durable._tag === "Active" && input.timeoutClaim
        ? "StoppingForTimeout"
        : durable._tag;
  const activeTimeoutBudget = input.hasExecutionTimeout && lifecycleHasActiveWork(durable);
  const cancellableWhileBound =
    input.waveStatus !== "settled" &&
    phase !== "Settled" &&
    phase !== "Paused" &&
    !(durable._tag === "Cancelling" && durable.wasPaused) &&
    (phase === "StoppingForTimeout" || activeTimeoutBudget);
  let provisional: ProvisionalResult | null = null;
  if (phase !== "Settled" && phase !== "Paused") {
    if (
      (phase === "StoppingForTimeout" && child !== "working") ||
      (child === "result_available" &&
        (activeTimeoutBudget ||
          (phase === "Active" && (input.turnLimitReached || input.undeliveredCapContinuation))))
    ) {
      provisional = "pause_or_timeout";
    } else if (child === "result_available") {
      if (input.expectsWorkspaceArtifact) provisional = "workspace";
      else if (input.restartPending) provisional = "restart";
      else if (input.waitingForStructuredResult) provisional = "structured_result";
    }
  }
  const workState: ChildProgress | "paused" =
    phase === "Settled"
      ? "result_available"
      : phase === "Paused"
        ? "paused"
        : provisional === null
          ? child
          : "working";
  return { phase, workState, provisional, cancellableWhileBound };
}

export function encodeDelegatedTaskLifecycle(
  lifecycle: Lifecycle,
  baseRow: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (lifecycle._tag === "Unrecognized") return lifecycle.raw;
  const {
    workState: _workState,
    pause: _pause,
    cancelledRunId: _cancelledRunId,
    cancellationReason: _cancellationReason,
    completionDelivery: _delivery,
    remainingAutoContinuations: _remainingAuto,
    autoResumePending: _autoResumePending,
    ...base
  } = baseRow;
  const { delivery } = lifecycle;
  const paused =
    lifecycle._tag === "Paused" || (lifecycle._tag === "Cancelling" && lifecycle.wasPaused);
  const pause =
    lifecycle._tag === "Paused"
      ? lifecycle.pause
      : lifecycle._tag === "Settled"
        ? null
        : lifecycle.lastPause;
  const cancelledRunId = "cancelledRunId" in lifecycle ? lifecycle.cancelledRunId : null;
  const cancellationReason =
    lifecycle._tag === "StoppingForTimeout"
      ? "execution_timeout"
      : lifecycle._tag === "Settled"
        ? lifecycle.cancellationReason
        : null;
  return {
    ...base,
    status:
      lifecycle._tag === "Settled"
        ? lifecycle.outcome
        : lifecycle._tag === "Paused"
          ? "waiting"
          : lifecycle.status,
    completedAt: paused ? null : base.completedAt,
    ...(paused ? { workState: "paused" } : {}),
    ...(pause === null ? {} : { pause }),
    ...(cancelledRunId !== null
      ? { cancelledRunId }
      : baseRow.cancelledRunId === undefined && "cancelledRunId" in baseRow
        ? { cancelledRunId: undefined }
        : {}),
    ...(cancellationReason === null ? {} : { cancellationReason }),
    ...(delivery._tag !== "Unset"
      ? {
          completionDelivery: {
            state: delivery._tag === "Disposed" ? "disposed" : delivery.state,
            observedByRunId: delivery.observedByRunId,
          },
        }
      : baseRow.completionDelivery === undefined && "completionDelivery" in baseRow
        ? { completionDelivery: undefined }
        : {}),
    ...lifecycle.budget,
  };
}

type DeliveryOperation =
  | { readonly op: "acknowledge" | "dispose"; readonly observedByRunId: RunId | null }
  | { readonly op: "claim" | "planPending" }
  | { readonly op: "delivered" }
  | { readonly op: "deliveryRunCancelled" | "droppedUnread"; readonly reserveAgain: boolean };

export type DelegatedTaskSignal =
  | { readonly _tag: "SyncChild"; readonly status: ActiveStatus }
  | { readonly _tag: "Resume"; readonly sourceRunId: RunId; readonly automatic: boolean }
  | { readonly _tag: "TimeoutMarkerCommitted"; readonly runId: RunId }
  | { readonly _tag: "TimeoutDisarmed" }
  | { readonly _tag: "ExplicitCancel"; readonly stopRunId?: RunId }
  | {
      readonly _tag: "ChildPaused";
      readonly cause: "turn_limit" | "execution_timeout";
      readonly pause: DelegatedTaskPause;
    }
  | { readonly _tag: "ChildPaused"; readonly cause: "undelivered"; readonly occurrenceRunId: RunId }
  | {
      readonly _tag: "ChildSettled";
      readonly outcome: Outcome;
      readonly runId?: RunId;
      readonly rolledBackBarrier?: boolean;
      readonly deliveryPlan?: "claim" | "planPending" | "dispose";
    }
  | { readonly _tag: "PauseReady" | "AutoResumeFailed" }
  | {
      readonly _tag: "PauseObservation";
      readonly occurrenceRunId: RunId;
      readonly release: boolean;
    }
  | ({ readonly _tag: "Delivery" } & DeliveryOperation);

type Guards = {
  readonly waveClosed?: boolean;
  readonly timeoutClaimed?: boolean;
  readonly parentStoppingChild?: boolean;
  readonly childActive?: boolean;
  readonly childInterrupted?: boolean;
  readonly sourceOutcome?: Outcome;
  readonly rolledBackBarrier?: boolean;
  readonly pauseSourceRolledBack?: boolean;
  readonly readyToSettle?: boolean;
  readonly madeProgress?: boolean;
  readonly observedPauseRunId?: RunId | undefined;
};

type Intent =
  | { readonly _tag: "PlanCompletionDelivery" | "GrantFreshTimeoutBudget" | "ClearTimeoutClaim" }
  | { readonly _tag: "TryAutoResume" | "OfferPauseWake" }
  | { readonly _tag: "UpdatePauseObservation"; readonly observedPauseRunId: RunId | undefined };

type Next = {
  readonly _tag: "Next";
  readonly next: Known;
  readonly intents: ReadonlyArray<Intent>;
};

type Transition =
  | Next
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Rejected"; readonly reason: string };

const unchanged = { _tag: "Unchanged" } satisfies Transition;
const reject = (reason: string): Transition => ({ _tag: "Rejected", reason });
const disposed = { _tag: "Disposed", observedByRunId: null } satisfies Delivery;
const pending = { _tag: "Owed", state: "pending", observedByRunId: null } satisfies Delivery;
const claimed = { ...pending, state: "claimed" } satisfies Delivery;

function changed(next: Known, ...intents: Intent[]): Next {
  if (next._tag === "Settled" && next.delivery._tag === "Owed") {
    intents.push({ _tag: "PlanCompletionDelivery" });
  }
  return { _tag: "Next", next, intents };
}

function settle(
  state: Known,
  outcome: Outcome,
  cancellationReason: "execution_timeout" | null,
  cancelledRunId: RunId | null,
  delivery = state.delivery,
): Next {
  const { autoResumePending: _autoResumePending, ...budget } = state.budget;
  const next = {
    _tag: "Settled",
    outcome,
    cancellationReason,
    cancelledRunId,
    budget,
    delivery,
  } satisfies Known;
  return delivery._tag === "Unset"
    ? changed(next, { _tag: "PlanCompletionDelivery" })
    : changed(next);
}

function updateDelivery(state: Known, operation: DeliveryOperation): Transition {
  const delivery = state.delivery;
  switch (operation.op) {
    case "acknowledge":
      return delivery._tag === "Disposed" ||
        (delivery._tag === "Handed" && delivery.state === "acknowledged")
        ? unchanged
        : changed({
            ...state,
            delivery: {
              _tag: "Handed",
              state: "acknowledged",
              observedByRunId: operation.observedByRunId,
            },
          });
    case "dispose":
      return delivery._tag === "Disposed"
        ? unchanged
        : changed({
            ...state,
            delivery: { _tag: "Disposed", observedByRunId: operation.observedByRunId },
          });
  }
  if (state._tag !== "Settled") return reject("Only settled tasks can reserve or deliver a wake.");
  switch (operation.op) {
    case "planPending":
      return delivery._tag === "Unset" ||
        (delivery._tag === "Owed" &&
          delivery.state === "pending" &&
          delivery.observedByRunId !== null)
        ? changed({ ...state, delivery: pending })
        : unchanged;
    case "claim":
      if (
        delivery._tag === "Unset" ||
        (delivery._tag === "Owed" &&
          (delivery.state === "pending" || delivery.observedByRunId !== null))
      ) {
        return changed({ ...state, delivery: claimed });
      }
      return unchanged;
    case "delivered":
    case "deliveryRunCancelled":
      if (delivery._tag !== "Owed" || delivery.state !== "claimed") return unchanged;
      return changed({
        ...state,
        delivery:
          operation.op === "delivered"
            ? { _tag: "Handed", state: "delivered", observedByRunId: null }
            : operation.reserveAgain
              ? claimed
              : pending,
      });
    case "droppedUnread":
      if (delivery._tag !== "Handed" || delivery.state !== "delivered") return unchanged;
      return changed({ ...state, delivery: operation.reserveAgain ? claimed : pending });
  }
}

function pauseWake(state: Extract<Known, { _tag: "Paused" }>): Intent {
  return { _tag: state.budget.autoResumePending ? "TryAutoResume" : "OfferPauseWake" };
}

export function transitionDelegatedTask(
  state: Lifecycle,
  signal: DelegatedTaskSignal,
  guards: Guards = {},
): Transition {
  if (state._tag === "Unrecognized") return reject("The delegated task lifecycle is unrecognized.");
  if (signal._tag === "Delivery") return updateDelivery(state, signal);
  if (signal._tag === "PauseObservation") {
    const observed = guards.observedPauseRunId;
    const occurrence =
      state._tag === "Paused"
        ? (state.pause.occurrenceRunId ?? state.pause.sourceRunId)
        : state._tag === "Cancelling" && state.wasPaused
          ? (state.lastPause.occurrenceRunId ?? state.lastPause.sourceRunId)
          : undefined;
    if (
      signal.release
        ? observed !== signal.occurrenceRunId
        : occurrence !== signal.occurrenceRunId || observed === occurrence
    )
      return unchanged;
    return changed(state, {
      _tag: "UpdatePauseObservation",
      observedPauseRunId: signal.release ? undefined : signal.occurrenceRunId,
    });
  }
  if (state._tag === "Settled") return unchanged;
  const { budget, delivery } = state;
  switch (signal._tag) {
    case "SyncChild":
      if (
        state._tag === "Paused" ||
        (state._tag === "Cancelling" && state.wasPaused) ||
        state.status === signal.status
      )
        return unchanged;
      return changed({ ...state, status: signal.status });
    case "Resume": {
      if (state._tag !== "Paused" || state.pause.sourceRunId !== signal.sourceRunId)
        return reject("This thread no longer owns the requested paused task run.");
      if (guards.waveClosed) return reject("The owning wave is stopping or has already settled.");
      const { pause } = state;
      const auto = budget.remainingAutoContinuations ?? 0;
      if (!pause.canContinueInSession || pause.requiredNativeSessionId === null)
        return reject("This pause left no resumable provider session.");
      if (pause.remainingContinuations <= 0)
        return reject(`This task has used all ${MAX_DELEGATED_TASK_CONTINUATIONS} continuations.`);
      if (
        signal.automatic &&
        (pause.reason !== "turn_limit" || !budget.autoResumePending || auto <= 0)
      )
        return reject("This paused task cannot continue in its original session.");
      if (guards.childActive) return reject("The delegated child already has active work.");
      const next: Known = {
        _tag: "Active",
        status: "running",
        delivery,
        lastPause: { ...pause, remainingContinuations: pause.remainingContinuations - 1 },
        budget: {
          ...budget,
          autoResumePending: false,
          ...(signal.automatic ? { remainingAutoContinuations: auto - 1 } : {}),
        },
      };
      return pause.reason === "execution_timeout"
        ? changed(next, { _tag: "GrantFreshTimeoutBudget" })
        : changed(next);
    }
    case "TimeoutMarkerCommitted":
      if (state._tag === "StoppingForTimeout" && state.cancelledRunId === signal.runId)
        return unchanged;
      if (state._tag !== "Active" || !guards.timeoutClaimed) return unchanged;
      return changed({ ...state, _tag: "StoppingForTimeout", cancelledRunId: signal.runId });
    case "TimeoutDisarmed": {
      if (state._tag === "Active" && guards.timeoutClaimed)
        return changed(state, { _tag: "ClearTimeoutClaim" });
      if (state._tag !== "StoppingForTimeout") return unchanged;
      return changed(
        { _tag: "Active", status: state.status, lastPause: state.lastPause, budget, delivery },
        { _tag: "ClearTimeoutClaim" },
      );
    }
    case "ExplicitCancel": {
      if (signal.stopRunId === undefined) {
        const pause =
          state._tag === "Paused"
            ? state.pause
            : state._tag === "Cancelling" && state.wasPaused
              ? state.lastPause
              : undefined;
        const runId =
          "cancelledRunId" in state ? state.cancelledRunId : (pause?.sourceRunId ?? null);
        return settle(
          state,
          "cancelled",
          pause?.reason === "execution_timeout" ? pause.reason : null,
          runId,
          disposed,
        );
      }
      const paused = state._tag === "Paused" || (state._tag === "Cancelling" && state.wasPaused);
      const cancel = {
        _tag: "Cancelling" as const,
        cancelledRunId: signal.stopRunId,
        budget,
        delivery: disposed,
      };
      const next: Known = paused
        ? {
            ...cancel,
            status: "waiting",
            wasPaused: true,
            lastPause: state._tag === "Paused" ? state.pause : state.lastPause,
          }
        : { ...cancel, status: state.status, wasPaused: false, lastPause: state.lastPause };
      if (
        state._tag === "Cancelling" &&
        state.cancelledRunId === signal.stopRunId &&
        delivery._tag === "Disposed" &&
        delivery.observedByRunId === null
      )
        return unchanged;
      return changed(next, { _tag: "ClearTimeoutClaim" });
    }
    case "ChildPaused": {
      if (
        guards.waveClosed ||
        guards.rolledBackBarrier ||
        (guards.timeoutClaimed && state._tag === "Active" && delivery._tag !== "Disposed")
      )
        return unchanged;
      let pause: DelegatedTaskPause;
      if (signal.cause === "execution_timeout") {
        if (
          state._tag !== "StoppingForTimeout" ||
          signal.pause.sourceRunId !== state.cancelledRunId ||
          (guards.sourceOutcome !== "interrupted" && guards.sourceOutcome !== "cancelled") ||
          delivery._tag === "Disposed" ||
          guards.childActive ||
          !signal.pause.canContinueInSession ||
          signal.pause.requiredNativeSessionId === null ||
          signal.pause.remainingContinuations <= 0
        )
          return unchanged;
        pause = signal.pause;
      } else {
        if (state._tag !== "Active") return unchanged;
        if (signal.cause === "undelivered") {
          if (guards.childInterrupted || state.lastPause === null) return unchanged;
          pause = {
            ...state.lastPause,
            occurrenceRunId: signal.occurrenceRunId,
            remainingContinuations: Math.min(
              MAX_DELEGATED_TASK_CONTINUATIONS,
              state.lastPause.remainingContinuations + 1,
            ),
          };
        } else {
          pause = signal.pause;
        }
      }
      if (
        signal.cause !== "undelivered" &&
        (signal.cause !== pause.reason ||
          pause.remainingContinuations !==
            (state.lastPause?.remainingContinuations ?? MAX_DELEGATED_TASK_CONTINUATIONS))
      )
        return reject("A pause must preserve the current continuation budget.");
      if (
        pause.remainingContinuations > MAX_DELEGATED_TASK_CONTINUATIONS ||
        (budget.remainingAutoContinuations ?? 0) > MAX_AUTO_CONTINUATIONS
      )
        return reject("The delegated task continuation budget is out of bounds.");
      const next = {
        _tag: "Paused",
        pause,
        reason: pause.reason,
        delivery,
        budget: {
          ...budget,
          autoResumePending:
            signal.cause === "turn_limit" &&
            guards.madeProgress === true &&
            pause.canContinueInSession &&
            pause.remainingContinuations > 0 &&
            (budget.remainingAutoContinuations ?? 0) > 0,
        },
      } satisfies Known;
      return changed(next, pauseWake(next));
    }
    case "ChildSettled": {
      if (
        guards.readyToSettle === false ||
        (state._tag === "Paused" && !signal.rolledBackBarrier && !guards.pauseSourceRolledBack)
      )
        return unchanged;
      if (state._tag === "StoppingForTimeout" && state.cancelledRunId !== signal.runId)
        return unchanged;
      if (
        delivery._tag === "Disposed" &&
        guards.parentStoppingChild &&
        (state._tag === "StoppingForTimeout" || (state._tag === "Active" && guards.timeoutClaimed))
      )
        return settle(state, "interrupted", null, null);
      if (state._tag === "Active" && guards.timeoutClaimed) return unchanged;
      const cancelled = state._tag === "Cancelling" && state.cancelledRunId === signal.runId;
      const pausedCancel = state._tag === "Cancelling" && state.wasPaused;
      const stopped = delivery._tag === "Disposed" && guards.childInterrupted;
      const outcome =
        state._tag === "StoppingForTimeout" || (cancelled && pausedCancel)
          ? "cancelled"
          : signal.rolledBackBarrier
            ? "interrupted"
            : (cancelled || stopped) && signal.outcome === "completed"
              ? "interrupted"
              : signal.outcome;
      const timedOut =
        state._tag === "StoppingForTimeout" ||
        (pausedCancel && state.lastPause.reason === "execution_timeout" && outcome === "cancelled");
      const settled = settle(
        state,
        outcome,
        timedOut ? "execution_timeout" : null,
        "cancelledRunId" in state ? state.cancelledRunId : null,
        cancelled ? disposed : delivery,
      );
      const plan = signal.deliveryPlan;
      if (
        plan === undefined ||
        (settled.next.delivery._tag !== "Unset" && settled.next.delivery._tag !== "Owed")
      )
        return settled;
      const reserved = updateDelivery(
        settled.next,
        plan === "dispose" ? { op: plan, observedByRunId: null } : { op: plan },
      );
      return reserved._tag === "Next" ? reserved : settled;
    }
    case "PauseReady":
      return state._tag === "Paused" ? changed(state, pauseWake(state)) : unchanged;
    case "AutoResumeFailed":
      return state._tag === "Paused" && state.budget.autoResumePending
        ? changed(
            { ...state, budget: { ...state.budget, autoResumePending: false } },
            { _tag: "OfferPauseWake" },
          )
        : unchanged;
  }
}

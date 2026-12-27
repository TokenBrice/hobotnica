import * as NodeUtil from "node:util";
import { assert } from "@effect/vitest";
import type { OrchestrationV2DomainEvent, OrchestrationV2Subagent } from "@hobotnica/contracts";
import { auditDelegatedTaskLifecycle } from "@hobotnica/shared/testing/delegatedTaskLifecycleAudit";
import * as Effect from "effect/Effect";
import type { EventSinkV2Shape } from "../EventSink.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";
import { cohortWasStopped } from "../RestartBackgroundNote.ts";

import {
  decodeDelegatedTaskRow,
  transitionDelegatedTask,
  type DelegatedTaskSignal,
} from "../orchestrator/delegatedTaskReducer.ts";

type Lifecycle = ReturnType<typeof decodeDelegatedTaskRow>;
type LifecycleOutcome = Extract<Lifecycle, { _tag: "Settled" }>["outcome"];

function deliverySignal(delivery: Lifecycle["delivery"]): DelegatedTaskSignal | undefined {
  switch (delivery._tag) {
    case "Unset":
      return undefined;
    case "Disposed":
      return { _tag: "Delivery", op: "dispose", observedByRunId: delivery.observedByRunId };
    case "Handed":
      return delivery.state === "delivered"
        ? { _tag: "Delivery", op: "delivered" }
        : { _tag: "Delivery", op: "acknowledge", observedByRunId: delivery.observedByRunId };
    case "Owed":
      return delivery.state === "claimed"
        ? { _tag: "Delivery", op: "claim" }
        : { _tag: "Delivery", op: "planPending" };
  }
}

function legalEdge(
  previous: Lifecycle,
  current: Lifecycle,
  guards: {
    readonly waveClosed: boolean;
    readonly pauseSourceRolledBack: boolean;
    readonly ownerWasStopped: boolean;
    readonly sourceOutcome?: LifecycleOutcome;
  },
): boolean {
  const delivery = deliverySignal(current.delivery);
  const matches = (
    signal: DelegatedTaskSignal,
    extra?: Parameters<typeof transitionDelegatedTask>[2],
  ) => {
    const decision = transitionDelegatedTask(previous, signal, { ...guards, ...extra });
    return decision._tag === "Next" && NodeUtil.isDeepStrictEqual(decision.next, current);
  };

  if (delivery !== undefined && matches(delivery)) return true;
  switch (current._tag) {
    case "Unrecognized":
      return false;
    case "Active":
      return (
        matches({ _tag: "SyncChild", status: current.status }) ||
        matches({ _tag: "TimeoutDisarmed" }) ||
        (previous._tag === "Paused" &&
          [false, true].some((automatic) =>
            matches({ _tag: "Resume", sourceRunId: previous.pause.sourceRunId, automatic }),
          ))
      );
    case "StoppingForTimeout":
      return (
        matches(
          { _tag: "TimeoutMarkerCommitted", runId: current.cancelledRunId },
          { timeoutClaimed: true },
        ) || matches({ _tag: "SyncChild", status: current.status })
      );
    case "Cancelling":
      return (
        matches({ _tag: "ExplicitCancel", stopRunId: current.cancelledRunId }) ||
        matches({ _tag: "SyncChild", status: current.status })
      );
    case "Paused":
      return (
        (current.pause.occurrenceRunId !== undefined &&
          matches({
            _tag: "ChildPaused",
            cause: "undelivered",
            occurrenceRunId: current.pause.occurrenceRunId,
          })) ||
        matches(
          { _tag: "ChildPaused", cause: current.reason, pause: current.pause },
          { madeProgress: current.budget.autoResumePending === true },
        ) ||
        // A failed automatic attempt is persisted as no longer pending (recordAutoResumeFailure).
        (previous._tag === "Paused" &&
          previous.budget.autoResumePending === true &&
          matches({ _tag: "AutoResumeFailed" }))
      );
    case "Settled":
      if (current.delivery._tag === "Owed") {
        const reserveAgain = current.delivery.state === "claimed";
        if (
          matches({ _tag: "Delivery", op: "deliveryRunCancelled", reserveAgain }) ||
          matches({ _tag: "Delivery", op: "droppedUnread", reserveAgain })
        )
          return true;
      }
      if (matches({ _tag: "ExplicitCancel" })) return true;
      return [
        undefined,
        "cancelledRunId" in previous ? (previous.cancelledRunId ?? undefined) : undefined,
        current.cancelledRunId ?? undefined,
      ].some((runId) => {
        const settlement = {
          _tag: "ChildSettled",
          outcome: current.outcome,
          ...(runId === undefined ? {} : { runId }),
          rolledBackBarrier: guards.pauseSourceRolledBack && current.outcome === "interrupted",
        } satisfies DelegatedTaskSignal;
        return (
          matches(settlement) ||
          (guards.ownerWasStopped && matches(settlement, { parentStoppingChild: true })) ||
          (delivery?._tag === "Delivery" &&
            (delivery.op === "claim" ||
              delivery.op === "dispose" ||
              delivery.op === "planPending") &&
            matches({ ...settlement, deliveryPlan: delivery.op }))
        );
      });
  }
}

function taskFromEvent(event: OrchestrationV2DomainEvent) {
  return event.type === "subagent.updated" || event.type === "delegated_task.paused"
    ? event.payload
    : undefined;
}

function inspectRow(row: OrchestrationV2Subagent) {
  const lifecycle = decodeDelegatedTaskRow(row);
  const rules: string[] = auditDelegatedTaskLifecycle(row)
    .filter(({ severity }) => severity === "error")
    .map(({ rule }) => rule);
  if (lifecycle._tag === "Unrecognized") rules.push("Unrecognized");
  return { lifecycle, rules };
}

export function assertDelegatedTaskEventPayloads(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  let observed = 0;
  for (const event of events) {
    const row = taskFromEvent(event);
    if (row === undefined) continue;
    observed++;
    assert.deepEqual(inspectRow(row).rules, [], event.id);
  }
  return observed;
}

function makeHistory() {
  return {
    rows: new Map<OrchestrationV2Subagent["id"], OrchestrationV2Subagent>(),
    childOutcomes: new Map<string, LifecycleOutcome>(),
    stoppedOwners: new Set<string>(),
  };
}

export function makeDelegatedTaskLifecycleOracle(options?: {
  readonly preserveHistoryAcrossStores: boolean;
}) {
  let observed = 0;
  let edges = 0;
  const errors: string[] = [];

  const history = options?.preserveHistoryAcrossStores ? makeHistory() : undefined;

  const wrapProjectionStore = (
    store: ProjectionStoreV2Shape,
    waves?: EventSinkV2Shape["waves"],
  ): ProjectionStoreV2Shape => {
    const { rows, childOutcomes, stoppedOwners } = history ?? makeHistory();
    const apply = store.apply;
    return {
      ...store,
      apply: (event) => {
        const raw = taskFromEvent(event);
        if (raw === undefined || raw.origin === "provider_native") {
          return apply(event).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (event.type === "run.updated") {
                  const { id, status } = event.payload;
                  if (cohortWasStopped(event.payload)) stoppedOwners.add(id);
                  switch (status) {
                    case "rolled_back":
                    case "interrupted":
                    case "cancelled":
                    case "failed":
                    case "completed":
                      childOutcomes.set(id, status);
                      break;
                    default:
                      childOutcomes.delete(id);
                  }
                }
              }),
            ),
          );
        }
        const label = `${event.type} ${event.id} (${raw.id})`;
        return Effect.suspend(() => {
          for (const rule of inspectRow(raw).rules) errors.push(`${label} writer: ${rule}`);
          return apply(event).pipe(
            Effect.tap(
              Effect.fnUntraced(function* () {
                observed++;
                const prev = rows.get(raw.id);
                // Match the projection upsert's COALESCE for omitted completion delivery.
                const next =
                  raw.completionDelivery === undefined && prev?.completionDelivery !== undefined
                    ? { ...raw, completionDelivery: prev.completionDelivery }
                    : raw;
                rows.set(raw.id, next);
                const { lifecycle, rules } = inspectRow(next);
                for (const rule of rules) errors.push(`${label} projection: ${rule}`);
                if (prev === undefined) return;
                const previous = decodeDelegatedTaskRow(prev);
                if (prev.observedPauseRunId !== next.observedPauseRunId) {
                  const occurrenceRunId = next.observedPauseRunId ?? prev.observedPauseRunId;
                  if (occurrenceRunId !== undefined) {
                    const observation = transitionDelegatedTask(
                      previous,
                      {
                        _tag: "PauseObservation",
                        occurrenceRunId,
                        release: next.observedPauseRunId === undefined,
                      },
                      { observedPauseRunId: prev.observedPauseRunId },
                    );
                    if (
                      observation._tag !== "Next" ||
                      !observation.intents.some(
                        (intent) =>
                          intent._tag === "UpdatePauseObservation" &&
                          intent.observedPauseRunId === next.observedPauseRunId,
                      )
                    )
                      errors.push(`${label} illegal pause observation: ${occurrenceRunId}`);
                  }
                }
                if (NodeUtil.isDeepStrictEqual(previous, lifecycle)) return;
                edges++;
                const sourceOutcome =
                  next.pause === undefined ? undefined : childOutcomes.get(next.pause.sourceRunId);
                const wave =
                  waves === undefined || next.waveId === undefined
                    ? undefined
                    : yield* waves.find(next.threadId, { waveId: next.waveId }).pipe(Effect.orDie);
                if (
                  !legalEdge(previous, lifecycle, {
                    ...(sourceOutcome === undefined ? {} : { sourceOutcome }),
                    waveClosed: wave?.status === "stopping" || wave?.status === "settled",
                    ownerWasStopped: next.runId !== null && stoppedOwners.has(next.runId),
                    pauseSourceRolledBack:
                      (next.completionWake === "wave_barrier" ||
                        next.completionWake === "group_barrier") &&
                      prev.pause !== undefined &&
                      childOutcomes.get(prev.pause.sourceRunId) === "rolled_back",
                  })
                ) {
                  errors.push(
                    `${label} illegal transition: ${NodeUtil.inspect(previous)} -> ${NodeUtil.inspect(lifecycle)}`,
                  );
                }
              }),
            ),
          );
        });
      },
    };
  };

  return {
    wrapProjectionStore,
    get observedEvents() {
      return observed;
    },
    assertLegal: () =>
      assert.deepEqual(errors, [], `${edges} transitions across ${observed} delegated task events`),
  };
}

import * as NodeUtil from "node:util";
import { assert } from "@effect/vitest";
import type { OrchestrationV2DomainEvent, OrchestrationV2Subagent } from "@hobotnica/contracts";
import { decodeDelegatedTaskLifecycle } from "@hobotnica/shared/delegatedTaskLifecycle";
import { auditDelegatedTaskLifecycle } from "@hobotnica/shared/testing/delegatedTaskLifecycleAudit";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";

const deliveryRank = { Unset: 0, Owed: 1, Handed: 2, Disposed: 3 };

function taskFromEvent(event: OrchestrationV2DomainEvent) {
  return event.type === "subagent.updated" || event.type === "delegated_task.paused"
    ? event.payload
    : undefined;
}

function inspectRow(row: OrchestrationV2Subagent) {
  const lifecycle = decodeDelegatedTaskLifecycle(row);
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

export function makeDelegatedTaskLifecycleOracle() {
  let observed = 0;
  const errors: string[] = [];

  const wrapProjectionStore = (store: ProjectionStoreV2Shape): ProjectionStoreV2Shape => {
    const rows = new Map<OrchestrationV2Subagent["id"], OrchestrationV2Subagent>();
    const apply = store.apply;
    return {
      ...store,
      apply: (event) => {
        const raw = taskFromEvent(event);
        if (raw === undefined || raw.origin === "provider_native") return apply(event);
        const label = `${event.type} ${event.id} (${raw.id})`;
        return Effect.suspend(() => {
          for (const rule of inspectRow(raw).rules) errors.push(`${label} writer: ${rule}`);
          return apply(event).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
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
                const previous = decodeDelegatedTaskLifecycle(prev);
                if (NodeUtil.isDeepStrictEqual(previous, lifecycle)) return;
                // shortcut: check monotonicity until transitionDelegatedTask can check reachability.
                if (previous._tag === "Settled" && lifecycle._tag !== "Settled") {
                  errors.push(`${label} phase: Settled -> ${lifecycle._tag}`);
                }
                if (deliveryRank[lifecycle.delivery._tag] < deliveryRank[previous.delivery._tag]) {
                  errors.push(
                    `${label} delivery: ${previous.delivery._tag} -> ${lifecycle.delivery._tag}`,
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
    assertLegal: () => assert.deepEqual(errors, []),
  };
}

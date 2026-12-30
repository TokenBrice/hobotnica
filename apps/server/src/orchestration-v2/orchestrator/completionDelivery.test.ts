import { afterAll, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  layerOrchestratorOverSql,
  layerSql,
  setupWithWorkspace,
} from "../DelegatedCompletionDelivery.testkit.ts";
import { makeDelegatedTaskLifecycleOracle } from "../testkit/delegatedTaskLifecycleOracle.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();
afterAll(lifecycleOracle.assertLegal);

it.effect("disposing a wake group's notice records it and owes the next group's notice", () =>
  Effect.gen(function* () {
    const {
      orchestrator,
      projection,
      groups,
      parentThreadId,
      parentRunId,
      request,
      delegate,
      setChildRun,
      settle,
    } = yield* setupWithWorkspace();
    const first = (yield* delegate(request("disabled-first"))).childThreadId!;
    const second = (yield* delegate(request("disabled-second", "Next"))).childThreadId!;
    yield* settle(first, yield* setChildRun(first, "completed"));
    yield* settle(second, yield* setChildRun(second, "completed"));
    const state = (name: string) =>
      Effect.map(groups.get(parentThreadId, parentRunId, name), (row) => row?.state);
    const delivery = Effect.map(
      projection.getRun(parentThreadId, parentRunId),
      (run) => run?.delegatedCompletion?.delivery,
    );
    const owed = (yield* delivery)!;
    const dispose = (generation: number) =>
      orchestrator.disposeDelegatedNotice({
        threadId: parentThreadId,
        parentRunId,
        generation,
        messageId: owed.messageId,
      });

    yield* dispose(owed.generation + 1);
    assert.equal(yield* state("Batch"), "settled_notice_owed");

    yield* dispose(owed.generation);
    assert.equal(yield* state("Batch"), "disposed");
    assert.equal(yield* state("Next"), "settled_notice_owed");
    assert.equal((yield* delivery)?.waveNotice?.wakeGroup, "Next");
    const { turnItems } = yield* orchestrator.getThreadRecords(parentThreadId, ["turnItems"]);
    assert.include(
      turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])).join(),
      "Wake group Batch reported results",
    );
  }).pipe(
    Effect.provide(layerOrchestratorOverSql(lifecycleOracle).pipe(Layer.provideMerge(layerSql))),
  ),
);

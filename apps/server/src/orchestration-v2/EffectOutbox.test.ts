import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

it.effect("prunes succeeded settlement cleanup claims and keeps running claims", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "settlement-prune-worker";
    const settledAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const enqueueAndClaim = (id: string) =>
      Effect.gen(function* () {
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:${id}`),
            threadId: ThreadId.make("thread:settlement-prune"),
            request: { type: "thread.settle-cleanup", settledAtMs },
          },
        ]);
        assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, id);
        assert.isTrue(yield* outbox.setSettlementScriptClaim(id, workerId, true));
      });
    const succeededId = "effect:settlement-succeeded";
    const runningId = "effect:settlement-running";
    yield* enqueueAndClaim(succeededId);
    assert.isTrue(yield* outbox.succeed({ effectId: succeededId, workerId }));
    yield* enqueueAndClaim(runningId);

    assert.equal(yield* outbox.pruneSettled, 0);
    yield* TestClock.adjust(EffectOutbox.SETTLED_EFFECT_RETENTION);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* outbox.pruneSettled, 1);
    assert.isTrue(Option.isNone(yield* outbox.get(succeededId)));
    const running = Option.getOrThrow(yield* outbox.get(runningId));
    assert.equal(running.status, "running");
    assert.deepInclude(running.request, { scriptClaimed: true });
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

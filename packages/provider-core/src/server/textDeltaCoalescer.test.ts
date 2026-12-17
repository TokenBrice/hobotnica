import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  makeProviderTextDeltaCoalescer,
  type ProviderTextDeltaUpdate,
} from "./textDeltaCoalescer.ts";

it.effect("completes buffered deltas once when the provider omits its empty final text", () =>
  Effect.gen(function* () {
    const updates: ProviderTextDeltaUpdate[] = [];
    const coalescer = yield* makeProviderTextDeltaCoalescer({
      flushIntervalMs: 50,
      emit: (update) =>
        Effect.sync(() => {
          updates.push(update);
        }),
    });
    const key = { turnId: "turn", itemId: "message" };
    yield* coalescer.append({ ...key, delta: "answer" });
    assert.equal(yield* coalescer.complete(key), "answer");
    yield* coalescer.flushTurn(key.turnId);
    assert.deepEqual(updates, [{ ...key, text: "answer", completed: true }]);
  }),
);

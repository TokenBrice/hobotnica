import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makePendingRuntimeRequests } from "./PendingRuntimeRequests.ts";

describe("PendingRuntimeRequests", () => {
  it.effect("keeps a replacement registered when the request it replaced unregisters", () =>
    Effect.gen(function* () {
      const pending = yield* makePendingRuntimeRequests<{ readonly attempt: number }>();
      const first = { attempt: 1 };
      const second = { attempt: 2 };
      yield* pending.register("request-1", first);
      yield* pending.register("request-1", second);
      yield* pending.unregister("request-1", first);
      assert.strictEqual(yield* pending.get("request-1"), second);
      yield* pending.unregister("request-1");
      assert.strictEqual(yield* pending.get("request-1"), undefined);
    }),
  );

  it.effect("takes every pending request at once and leaves none behind", () =>
    Effect.gen(function* () {
      const pending = yield* makePendingRuntimeRequests<string>();
      yield* pending.register("a", "approval");
      yield* pending.register("b", "user_input");
      assert.strictEqual(yield* pending.size, 2);
      assert.deepStrictEqual(yield* pending.values, ["approval", "user_input"]);
      assert.deepStrictEqual(yield* pending.takeAll, ["approval", "user_input"]);
      assert.strictEqual(yield* pending.size, 0);
    }),
  );
});

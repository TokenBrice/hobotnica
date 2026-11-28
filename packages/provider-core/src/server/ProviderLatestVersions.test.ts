import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

describe("ProviderLatestVersions", () => {
  it.effect("never executes remote lookups and always returns null offline", () =>
    Effect.gen(function* () {
      let lookups = 0;
      const lookup = Effect.sync(() => {
        lookups += 1;
        return "2.0.0";
      });

      const fromLayer = yield* ProviderLatestVersions.ProviderLatestVersions;
      expect(yield* fromLayer.cached("@example/cli", lookup)).toBeNull();
      expect(yield* fromLayer.cached("@example/cli", lookup, { fresh: true })).toBeNull();
      yield* fromLayer.invalidate("@example/cli");
      yield* fromLayer.invalidateAll;

      const fromMake = yield* ProviderLatestVersions.make([["@example/cli", "1.0.0"]]);
      expect(yield* fromMake.cached("@example/cli", lookup)).toBeNull();
      yield* fromMake.invalidate("@example/cli");
      yield* fromMake.invalidateAll;

      expect(lookups).toBe(0);
    }).pipe(Effect.provide(ProviderLatestVersions.layer)),
  );
});

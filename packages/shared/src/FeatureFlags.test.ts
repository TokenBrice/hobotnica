import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FeatureFlags from "./FeatureFlags.ts";

it.effect("resolves T3CODE_FEATURE_FLAGS lists", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<
      readonly [string | undefined, Partial<FeatureFlags.FeatureFlagValues>]
    > = [
      [undefined, {}],
      [" github_app_client_id=Iv23=x ", { githubAppClientId: Option.some("Iv23=x") }],
      // The retired secret_providers flag and unknown names are ignored.
      ["secret_providers,typo_flag", {}],
      [
        "secret_providers=maybe,github_app_client_id=Iv23",
        { githubAppClientId: Option.some("Iv23") },
      ],
    ];
    for (const [list, expected] of cases) {
      assert.deepStrictEqual(yield* FeatureFlags.resolve(list), {
        githubAppClientId: Option.none(),
        ...expected,
      });
    }
  }),
);

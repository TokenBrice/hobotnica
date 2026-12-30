import type * as Effect from "effect/Effect";
import * as Random from "effect/Random";

/** Seeds randomness only: `it.effect` already provides the `TestClock` a test adjusts. */
export function provideDeterministicTestRuntime<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: { readonly randomSeed?: number } = {},
) {
  return effect.pipe(Random.withSeed(options.randomSeed ?? 0x1234_5678));
}

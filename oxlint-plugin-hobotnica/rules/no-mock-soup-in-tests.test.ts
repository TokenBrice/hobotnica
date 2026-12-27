import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-mock-soup-in-tests", {
  filename: "fixture.test.ts",
});

describe("hobotnica/no-mock-soup-in-tests", () => {
  rule.invalid(
    "rejects a layer made of unused methods",
    `
    import * as Layer from "effect/Layer";
    import * as Effect from "effect/Effect";
    export const layer = Layer.succeed(Store, {
      read: () => Effect.die("unused"), write: unusedWrite,
    });
  `,
  );

  rule.invalid(
    "rejects a no-op service passed directly to an effect",
    `
    import { Effect as E, Stream } from "effect";
    export const program = E.provideService(task, Store, {
      read: () => E.succeed([]), write: () => E.void, listen: Stream.empty,
    });
  `,
  );

  rule.valid(
    "allows narrow services, real methods and instrumented implementations",
    `
    import * as Layer from "effect/Layer";
    import * as Effect from "effect/Effect";
    export const narrow = Layer.succeed(Store, { stop: () => Effect.void });
    export const fake = Layer.succeed(Store, {
      read: () => Effect.sync(() => items), save: () => Effect.void, stop: () => Effect.void,
    });
    export const wrapped = Layer.succeed(Store, { ...real, save: unused, stop: unused });
  `,
  );

  rule.valid(
    "ignores unrelated APIs",
    `
    export const layer = Layer.succeed(Store, { read: unusedRead, write: unusedWrite });
  `,
  );
});

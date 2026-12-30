import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-manual-effect-runtime-in-tests", {
  filename: "fixture.test.ts",
});

describe("hobotnica/no-manual-effect-runtime-in-tests", () => {
  rule.valid(
    "allows @effect/vitest effect tests",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("runs an Effect", () => Effect.succeed("ok"));
    `,
  );

  const runtimeMethods = [
    "runCallback",
    "runCallbackWith",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseExit",
    "runPromiseExitWith",
    "runPromiseWith",
    "runSync",
    "runSyncExit",
    "runSyncExitWith",
    "runSyncWith",
  ] as const;

  for (const method of runtimeMethods) {
    rule.invalid(
      `reports Effect.${method}`,
      `
        import * as Effect from "effect/Effect";

        test("runs an Effect", () => {
          Effect.${method}(Effect.succeed("ok"));
        });
      `,
      (output) => {
        assert.match(output, /Use @effect\/vitest with it\.effect/);
      },
    );
  }

  rule.valid(
    "ignores computed dynamic keys and shadowed Effect identifiers",
    `
      import * as Effect from "effect/Effect";

      const runPromise = "noop";
      const obj = { noop: (_x: unknown) => {} };
      obj[runPromise](Effect.void);

      function local(Effect: { runPromise: (x: unknown) => void }) {
        Effect.runPromise("not effect");
      }
    `,
  );

  rule.invalid(
    "reports Effect.runPromise passed to .pipe()",
    `
      import * as Effect from "effect/Effect";

      test("runs in pipe", () => Effect.succeed("ok").pipe(Effect.runPromise));
    `,
  );

  rule.invalid(
    "reports Effect.runPromise passed to pipe()",
    `
      import * as Effect from "effect/Effect";
      import { pipe } from "effect/Function";

      test("runs in pipe", () => pipe(Effect.succeed("ok"), Effect.runPromise));
    `,
  );

  rule.invalid(
    "reports aliased namespace and static bracket access",
    `
      import * as Eff from "effect/Effect";

      test("runs aliased", () => {
        Eff.runSync(Eff.void);
        Eff["runPromise"](Eff.void);
      });
    `,
    undefined,
    2,
  );

  rule.invalid(
    "reports ManagedRuntime.make",
    `
      import * as Layer from "effect/Layer";
      import * as ManagedRuntime from "effect/ManagedRuntime";

      test("makes a runtime", () => {
        ManagedRuntime.make(Layer.empty);
      });
    `,
  );

  for (const source of ["effect/Function", "effect"]) {
    rule.invalid(
      `reports Effect.runPromise passed to a pipe alias imported from ${source}`,
      `
        import * as Effect from "effect/Effect";
        import { pipe as chain } from "${source}";

        test("runs in pipe", () => chain(Effect.succeed("ok"), Effect.runPromise));
      `,
    );
  }

  rule.valid(
    "ignores local functions that shadow or share the name of pipe",
    `
      import * as Effect from "effect/Effect";
      import { pipe as chain } from "effect/Function";

      const pipe = (...values: ReadonlyArray<unknown>) => values;

      test("collects values", () => {
        const chain = (...values: ReadonlyArray<unknown>) => values;
        chain(Effect.void, Effect.runPromise);
        pipe(Effect.void, Effect.runPromise);
      });
    `,
  );
});

const productionRule = createOxlintRuleHarness("hobotnica/no-manual-effect-runtime-in-tests");

productionRule.valid(
  "allows production runtime boundaries",
  `
    import * as Effect from "effect/Effect";

    export const main = () => Effect.runPromise(Effect.void);
  `,
);

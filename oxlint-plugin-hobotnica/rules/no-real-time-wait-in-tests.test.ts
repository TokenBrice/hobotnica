import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-real-time-wait-in-tests", {
  filename: "fixture.test.ts",
});

const REAL_CLOCK = /Real-clock wait in a test/;
const UNDRIVEN = /never fire without `TestClock.adjust`/;
const MIXED = /they never meet/;

describe("hobotnica/no-real-time-wait-in-tests", () => {
  rule.valid(
    "allows TestClock-driven sleeps and timeout safety nets",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      it.effect("fires after a minute", () =>
        Effect.gen(function* () {
          const fiber = yield* Effect.sleep("1 minute").pipe(Effect.forkChild);
          yield* TestClock.adjust("1 minute");
          yield* fiber.await;
        }),
      );

      it.live("spawns a fixture", () => Effect.void.pipe(Effect.timeout("5 seconds")));
    `,
  );

  rule.valid(
    "ignores sleeps inside strings and child-process script templates",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.live("runs a script", () =>
        Effect.sync(() => [
          "setTimeout(() => process.exit(0), 50)",
          \`await new Promise((resolve) => setTimeout(resolve, 10)); Effect.sleep(1)\`,
        ]),
      );
    `,
  );

  rule.valid(
    "ignores shared helpers in files that drive the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const slowStep = (delay: number) =>
        Effect.gen(function* () {
          if (delay > 0) yield* Effect.sleep(delay);
        });

      it.effect("advances", () => slowStep(5).pipe(Effect.andThen(TestClock.adjust(5))));
    `,
  );

  rule.valid(
    "ignores bare setTimeout callbacks outside promise executors",
    `
      import { it } from "vitest";

      it("schedules work", () => {
        const handle = setTimeout(() => {}, 1000);
        clearTimeout(handle);
      });
    `,
  );

  rule.invalid(
    "reports Effect.sleep under it.live",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.live("waits", () => Effect.sleep("50 millis"));
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports retry schedules under curried testers",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      it.live.skipIf(false)("polls", () =>
        Effect.void.pipe(Effect.retry(Schedule.spaced("10 millis"))),
      );
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports Effect.delay under plain it",
    `
      import { it } from "vitest";
      import * as Effect from "effect/Effect";

      it("delays", async () => {
        await Effect.runPromise(Effect.void.pipe(Effect.delay("10 millis")));
      });
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports it.effect inside an excludeTestServices layer as a real-clock wait",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as TestClock from "effect/testing/TestClock";

      it.layer(Layer.empty, { excludeTestServices: true })("live services", (it) => {
        it.effect("waits", () => Effect.sleep("10 millis"));
      });

      it.effect("advances", () => TestClock.adjust(1));
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports it.effect sleeps in files that never adjust the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("hangs", () => Effect.sleep("200 millis"));
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.invalid(
    "reports an undriven sleep even when another test drives the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      it.effect("advances", () => TestClock.adjust("1 minute"));
      it.effect("hangs", () => Effect.sleep("1 minute"));
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.invalid(
    "reports a helper's sleep that a live test calls in a file that drives the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const pause = () => Effect.sleep("1 second");
      it.effect("advances", () => Effect.all([pause(), TestClock.adjust("1 second")]));
      it.live("waits", () => pause());
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.valid(
    "allows a sleep when a shared helper drives the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const advance = TestClock.adjust("1 minute");
      it.effect("advances", () => Effect.all([Effect.sleep("1 minute"), advance]));
    `,
  );

  rule.invalid(
    "reports only the test that never calls the shared driver helper",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const advance = () => TestClock.adjust("1 minute");
      it.effect("advances", () => Effect.all([Effect.sleep("1 minute"), advance()]));
      it.effect("hangs", () => Effect.sleep("2 minutes"));
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
      assert.match(output, /fixture\.test\.ts:8:/);
    },
  );

  rule.valid(
    "allows sleeps driven through a chain of helpers",
    `
      import { describe, it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      function advance() {
        return TestClock.adjust("1 minute");
      }
      const settle = (work: Effect.Effect<void>) => Effect.all([work, advance()]);
      it.effect("settles", () => settle(Effect.sleep("1 minute")));

      const suite = () =>
        describe("suite", () => {
          const tick = TestClock.setTime(60_000);
          it.effect("ticks", () => Effect.all([Effect.sleep("1 minute"), tick]));
        });
      suite();
    `,
  );

  rule.invalid(
    "does not take a property of the same name for a driver helper",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const advance = () => TestClock.adjust("1 minute");
      it.effect("advances", () => advance());
      it.effect("hangs", () => {
        const cursor = { advance: Effect.void };
        return Effect.all([Effect.sleep("1 minute"), cursor.advance]);
      });
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.invalid(
    "reports Effect.sleep inside a predicate polling loop",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      let ready = false;
      it.live("waits", () =>
        Effect.gen(function* () {
          while (!ready) {
            yield* Effect.sleep("10 millis");
          }
        }),
      );
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports a real setTimeout wait inside a suppressed polling loop",
    `
      import { it } from "vitest";

      let ready = false;
      it("waits", async () => {
        // oxlint-disable-next-line hobotnica/no-polling-loop-in-tests -- polling loop suppressed, real timer still forbidden
        while (!ready) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports looping helpers even when the file drives the TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const waitThreeTimes = Effect.gen(function* () {
        for (let attempt = 0; attempt < 3; attempt++) {
          yield* Effect.sleep("10 millis");
        }
      });

      it.effect("advances", () => TestClock.adjust(1));
      it.live("waits", () => waitThreeTimes);
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.invalid(
    "reports promise-wrapped setTimeout in vitest tests",
    `
      import { it } from "vitest";

      it.each([1])("waits %s", async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
      assert.notMatch(output, MIXED);
    },
  );

  rule.invalid(
    "reports promise-wrapped setTimeout under it.effect as a mixed clock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("waits", () =>
        Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10))),
      );
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
      assert.match(output, MIXED);
    },
  );

  rule.invalid(
    "reports TestClock sleeps when TestClock.adjust appears only in a comment",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      // Callers would normally TestClock.adjust("1 minute") here.
      const note = "TestClock.setTime";
      it.effect("hangs", () => Effect.sleep("1 minute"));
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.invalid(
    "reports timers hidden in module-level helpers",
    `
      import { setTimeout as delay } from "node:timers/promises";
      import { it } from "vitest";

      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const pause = () => delay(10);

      it("waits", async () => {
        await sleep(10);
        await pause();
      });
    `,
    (output) => {
      assert.equal(output.match(/Real-clock wait in a test/g)?.length, 2);
      assert.notMatch(output, MIXED);
    },
    2,
  );

  rule.invalid(
    "reports awaited timers/promises sleeps",
    `
      import * as NodeTimers from "node:timers/promises";
      import { setTimeout as sleep } from "node:timers/promises";
      import { it } from "vitest";

      it("waits", async () => {
        await NodeTimers.setTimeout(10);
        await sleep(10);
      });
    `,
    (output) => {
      assert.equal(output.match(/Real-clock wait in a test/g)?.length, 2);
    },
    2,
  );
  rule.invalid(
    "reports waits under aliased @effect/vitest imports",
    `
      import { it as effectIt } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      effectIt.live("waits", () => Effect.sleep("50 millis"));
      effectIt.effect("hangs", () => Effect.sleep("1 minute"));
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
      assert.match(output, UNDRIVEN);
    },
    2,
  );

  rule.invalid(
    "does not let a shadowed local name satisfy TestClock driving",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const advance = () => TestClock.adjust("1 minute");
      it.effect("advances", () => advance());
      it.effect("hangs", () => {
        const advance = () => Effect.void;
        return Effect.all([Effect.sleep("1 minute"), advance()]);
      });
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.valid(
    "does not confuse a local shadowed helper in it.live with a TestClock helper",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const wait = () => Effect.sleep("1 second");
      it.effect("advances", () => Effect.all([wait(), TestClock.adjust("1 second")]));
      it.live("other", () => {
        const wait = () => Effect.void;
        return wait();
      });
    `,
  );

  rule.invalid(
    "reports a helper sleep called by an undriven it.effect even when another test drives TestClock",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as TestClock from "effect/testing/TestClock";

      const pause = () => Effect.sleep("1 second");
      it.effect("unrelated", () => TestClock.adjust("1 second"));
      it.effect("hangs", () => pause());
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );

  rule.invalid(
    "reports promise-wrapped globalThis.setTimeout",
    `
      import { it } from "vitest";

      it("waits", async () => {
        await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
      });
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  rule.valid(
    "ignores computed dynamic keys on Effect",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      const sleep = "succeed";
      it.live("dynamic", () => (Effect as Record<string, (v: string) => Effect.Effect<string>>)[sleep]("ok"));
    `,
  );
});

for (const filename of [
  "fixture.testkit.ts",
  "testkit/OrchestratorScenario.ts",
  "fixture.integration.ts",
]) {
  const widenedRule = createOxlintRuleHarness("hobotnica/no-real-time-wait-in-tests", {
    filename,
  });

  widenedRule.invalid(
    `reports promise-wrapped setTimeout in ${filename}`,
    `
      export const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  widenedRule.invalid(
    `reports looping Effect.sleep in ${filename}`,
    `
      import * as Effect from "effect/Effect";

      export const poll = (done: () => boolean) =>
        Effect.gen(function* () {
          while (!done()) {
            yield* Effect.sleep("10 millis");
          }
        });
    `,
    (output) => {
      assert.match(output, REAL_CLOCK);
    },
  );

  widenedRule.valid(
    `allows caller-driven Effect.sleep helpers in test-free ${filename}`,
    `
      import * as Effect from "effect/Effect";

      export const delayed = (ms: number) => Effect.sleep(ms);
    `,
  );

  widenedRule.invalid(
    `reports undriven Effect.sleep when ${filename} defines tests`,
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      it.effect("hangs", () => Effect.sleep("1 minute"));
    `,
    (output) => {
      assert.match(output, UNDRIVEN);
    },
  );
}

const productionRule = createOxlintRuleHarness("hobotnica/no-real-time-wait-in-tests");

productionRule.valid(
  "ignores non-test files",
  `
    import * as Effect from "effect/Effect";

    const it = { live: (_name: string, run: () => unknown) => run() };
    it.live("waits", () => Effect.sleep("1 second"));
  `,
);

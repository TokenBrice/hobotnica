import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-unbounded-retry");

describe("hobotnica/no-unbounded-retry", () => {
  rule.invalid(
    "reports a schedule that recurs forever",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry(Schedule.spaced("1 second")));
    `,
  );

  rule.invalid(
    "follows a const schedule in a policy object",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");

      export const program = connect.pipe(Effect.retry({ schedule: BACKOFF, while: () => true }));
    `,
  );

  rule.invalid(
    "reports a policy with only a `while` condition",
    `
      import * as Effect from "effect/Effect";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry({ while: () => true }));
    `,
  );

  rule.invalid(
    "reports a policy with only an `until` condition, even when a comment names `times:`",
    `
      import * as Effect from "effect/Effect";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(Effect.retry({ until: () => false /* times: 3 */ }));
    `,
  );

  rule.invalid(
    "reads a string-literal schedule key",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const BACKOFF = Schedule.exponential("100 millis");

      export const program = connect.pipe(Effect.retry({ "schedule": BACKOFF }));
    `,
  );

  rule.valid(
    "reads shorthand and string-literal `times` keys, and trusts a spread",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      declare const bounded: { readonly times: number };
      const times = 3;
      const POLICY = { times: 3, schedule: Schedule.spaced("1 second") } as const;

      export const asserted = connect.pipe(Effect.retry(POLICY));
      export const shorthand = connect.pipe(
        Effect.retry({ times, schedule: Schedule.spaced("1 second") }),
      );
      export const quoted = connect.pipe(
        Effect.retry({ "times": 3, schedule: Schedule.spaced("1 second") }),
      );
      export const spread = connect.pipe(Effect.retry({ ...bounded, while: () => true }));
    `,
  );

  rule.valid(
    "allows a count or duration bound",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const counted = connect.pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
      );
      export const limited = connect.pipe(
        Effect.retry(Schedule.exponential("100 millis").pipe(Schedule.upTo({ duration: "1 minute" }))),
      );
    `,
  );

  rule.valid(
    "allows a later timeout in the same pipeline",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const program = connect.pipe(
        Effect.retry(Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
      export const dataFirst = Effect.retry(connect, Schedule.spaced("1 second")).pipe(
        Effect.timeout("30 seconds"),
      );
      export const conditional = connect.pipe(
        Effect.retry({ while: () => true }),
        Effect.timeout("30 seconds"),
      );
    `,
  );

  rule.invalid(
    "does not take a later argument of an unrelated call for a timeout",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      declare const first: <A>(a: A, b: unknown) => A;

      export const program = first(
        Effect.retry(connect, Schedule.spaced("1 second")),
        Effect.timeout("30 seconds"),
      );
    `,
  );
});

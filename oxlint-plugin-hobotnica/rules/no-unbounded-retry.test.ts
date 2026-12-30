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
  rule.invalid(
    "reports aliased schedules, interior comments, min/concat, and all-unbounded max",
    `
      import * as Effect from "effect/Effect";
      import * as S from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const aliased = connect.pipe(Effect.retry(S.spaced("1 second")));
      export const commented = connect.pipe(
        Effect.retry(S.spaced("1 second") /* Schedule.recurs(3) */),
      );
      export const unboundedMax = connect.pipe(
        Effect.retry(S.max([S.fixed("5 seconds"), S.spaced("10 seconds")])),
      );
      export const unboundedMin = connect.pipe(
        Effect.retry(S.min([S.spaced("1 second"), S.recurs(3)])),
      );
      export const unboundedConcat = connect.pipe(
        Effect.retry(S.recurs(3).pipe(S.concat(S.spaced("1 second")))),
      );
    `,
    undefined,
    5,
  );

  rule.valid(
    "allows bounded Schedule.max, chained .pipe(Effect.timeout), and outer Effect.timeout",
    `
      import * as Effect from "effect/Effect";
      import * as S from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;

      export const boundedMax = connect.pipe(
        Effect.retry(S.max([S.spaced("1 second"), S.recurs(3)])),
      );
      export const chainedPipe = connect
        .pipe(Effect.retry(S.spaced("1 second")))
        .pipe(Effect.timeout("30 seconds"));
      export const outerTimeout = Effect.timeout(
        Effect.retry(connect, S.spaced("1 second")),
        "30 seconds",
      );
      export const outerPipeTimeout = Effect.timeout(
        connect.pipe(Effect.retry(S.spaced("1 second"))),
        "30 seconds",
      );
    `,
  );

  rule.invalid(
    "reports an unbounded const schedule shared by several branches",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const base = Schedule.spaced("1 second");

      export const repeated = Effect.retry(connect, Schedule.max([base, base]));
      export const jittered = Effect.retry(
        connect,
        Schedule.max([Schedule.jittered(base), base]),
      );
      export const piped = Effect.retry(
        connect,
        Schedule.max([base, base.pipe(Schedule.jittered)]),
      );
    `,
    undefined,
    3,
  );

  rule.valid(
    "allows a shared const schedule next to a bounded branch",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const base = Schedule.spaced("1 second");

      export const program = Effect.retry(
        connect,
        Schedule.max([base, base, Schedule.recurs(3)]),
      );
    `,
  );

  rule.invalid(
    "terminates on schedules that reference themselves",
    `
      import * as Effect from "effect/Effect";
      import * as Schedule from "effect/Schedule";

      declare const connect: Effect.Effect<void, Error>;
      const direct = Schedule.max([direct, Schedule.spaced("1 second")]);
      const left = Schedule.jittered(right);
      const right = Schedule.jittered(left);
      const recursive = Schedule.min([recursive, Schedule.spaced("1 second")]);

      export const unknownDirect = Effect.retry(connect, direct);
      export const unknownMutual = Effect.retry(connect, left);
      export const unbounded = Effect.retry(connect, recursive);
    `,
  );
});

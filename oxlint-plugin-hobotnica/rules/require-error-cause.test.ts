import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/require-error-cause");

describe("hobotnica/require-error-cause", () => {
  rule.invalid(
    "reports a mapError that drops the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly path: string }) {} }

      export const program = read.pipe(Effect.mapError(() => new ReadFailed({ path: "a" })));
    `,
  );

  rule.invalid(
    "reports a catch that fails with a new error from an Effect.gen body",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly path: string }) {} }

      export const program = read.pipe(
        Effect.catch((_error) =>
          Effect.gen(function* () {
            yield* Effect.log("failed");
            return yield* Effect.fail(new ReadFailed({ path: "a" }));
          }),
        ),
      );
    `,
  );

  rule.valid(
    "allows passing the failure as cause",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly cause: unknown }) {} }

      export const program = read.pipe(Effect.mapError((cause) => new ReadFailed({ cause })));
    `,
  );

  rule.valid(
    "allows a handler that reads the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input: { readonly detail: string }) {} }

      export const program = read.pipe(
        Effect.mapError((error) => new ReadFailed({ detail: error.message })),
      );
    `,
  );

  rule.valid(
    "allows dropping the failure after logging it",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed {}

      export const program = read.pipe(
        Effect.tapError(Effect.logWarning),
        Effect.mapError(() => new ReadFailed()),
      );
    `,
  );

  rule.valid(
    "ignores a value an Effect.gen recovery succeeds with",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<Map<string, string>, Error>;

      export const program = read.pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* Effect.log("recovering");
            return new Map<string, string>();
          }),
        ),
      );
    `,
  );

  rule.invalid(
    "reports when the logging step is not the one directly before",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed {}

      export const program = read.pipe(
        Effect.tapError(Effect.logWarning),
        Effect.flatMap(() => Effect.fail(new Error("write"))),
        Effect.mapError(() => new ReadFailed()),
      );
    `,
  );

  rule.valid(
    "ignores values a handler builds without failing with them",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<Map<string, string>, Error>;

      export const program = read.pipe(Effect.catch(() => Effect.succeed(new Map())));
    `,
  );
  rule.invalid(
    "reports Effect.catchTags and Effect.catchIf handlers that drop the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, { readonly _tag: "Failed" }>;
      class ReadFailed {}

      export const byTags = read.pipe(
        Effect.catchTags({ Failed: () => Effect.fail(new ReadFailed()) }),
      );
      export const byIf = read.pipe(
        Effect.catchIf(
          (err) => err._tag === "Failed",
          () => Effect.fail(new ReadFailed()),
        ),
      );
    `,
    undefined,
    2,
  );

  rule.invalid(
    "reports errors wrapped in type assertions or given a static literal cause",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed { constructor(readonly input?: { readonly cause?: unknown }) {} }

      export const asserted = read.pipe(Effect.mapError(() => new ReadFailed() as ReadFailed));
      export const satisfied = read.pipe(Effect.mapError(() => new ReadFailed() satisfies ReadFailed));
      export const literalCause = read.pipe(
        Effect.mapError(() => new ReadFailed({ cause: "static string" })),
      );
    `,
    undefined,
    3,
  );

  rule.valid(
    "allows Effect.catchTags and Effect.catchIf when keeping the failure as cause",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, { readonly _tag: "Failed" }>;
      class ReadFailed { constructor(readonly input: { readonly cause: unknown }) {} }

      export const byTags = read.pipe(
        Effect.catchTags({ Failed: (cause) => Effect.fail(new ReadFailed({ cause })) }),
      );
      export const byIf = read.pipe(
        Effect.catchIf(
          (err) => err._tag === "Failed",
          (cause) => Effect.fail(new ReadFailed({ cause })),
        ),
      );
    `,
  );

  rule.invalid(
    "reports an explicit static cause even when the handler reads the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed extends Error {}

      export const mapped = read.pipe(
        Effect.mapError((e) => new ReadFailed(e.message, { cause: "static" })),
      );
      export const dataFirst = Effect.mapError(
        read,
        (e) => new ReadFailed(e.message, { cause: "static" }),
      );
      export const overridden = read.pipe(
        Effect.mapError((e) => new ReadFailed(e.message, { ...e, cause: "static" })),
      );
    `,
    undefined,
    3,
  );

  rule.valid(
    "allows a static cause after logging, a real cause, and an absent cause that reads the failure",
    `
      import * as Effect from "effect/Effect";

      declare const read: Effect.Effect<string, Error>;
      class ReadFailed extends Error {}

      export const logged = read.pipe(
        Effect.tapError((e) => Effect.logError(e)),
        Effect.mapError((e) => new ReadFailed(e.message, { cause: "static" })),
      );
      export const kept = read.pipe(
        Effect.mapError((e) => new ReadFailed(e.message, { cause: e })),
      );
      export const spreadLast = read.pipe(
        Effect.mapError((e) => new ReadFailed(e.message, { cause: "static", ...e })),
      );
      export const absent = read.pipe(Effect.mapError((e) => new ReadFailed(e.message)));
    `,
  );
});

import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-inline-schema-compile");

describe("hobotnica/no-inline-schema-compile", () => {
  rule.valid(
    "allows schema compilers hoisted to module scope",
    `
      import { Schema } from "effect";

      const User = Schema.Struct({ name: Schema.String });
      const decodeUser = Schema.decodeUnknownEffect(User);

      export const parseUser = (input: unknown) => decodeUser(input);
    `,
  );

  rule.valid(
    "allows factory helpers that return a precompiled decoder",
    `
      import { Schema } from "effect";

      export const makeParser = <A, I>(schema: Schema.Codec<A, I>) => {
        const decode = Schema.decodeUnknownEffect(schema);
        return (input: unknown) => decode(input);
      };
    `,
  );

  rule.valid(
    "allows schema construction helpers that use encode transformations",
    `
      import { Schema } from "effect";

      export const makePrettyJson = <S extends Schema.Top>(schema: S) =>
        Schema.fromJsonString(schema).pipe(
          Schema.encode({
            decode: Schema.String,
            encode: Schema.String,
          }),
        );
    `,
  );

  rule.valid(
    "allows dynamic schema parameters that cannot be hoisted to module scope",
    `
      import { Schema } from "effect";

      export const parseWith = <A, I>(schema: Schema.Codec<A, I>, input: unknown) =>
        Schema.decodeUnknownEffect(schema)(input);
    `,
  );

  rule.valid(
    "allows a local decoder compiled from a parameter's schema",
    `
      import { Schema } from "effect";

      export const parseWith = (options: { schema: Schema.Top }, input: unknown) => {
        const decode = Schema.decodeUnknownEffect(options.schema);
        return decode(input);
      };
    `,
  );

  rule.invalid(
    "reports a static schema compiled into a local const on every call",
    `
      import { Schema } from "effect";

      const User = Schema.Struct({ name: Schema.String });

      export const parseUser = (input: unknown) => {
        const decode = Schema.decodeUnknownEffect(User);
        return decode(input);
      };
    `,
    (output) => {
      assert.match(output, /Hoist Schema\.decodeUnknownEffect/);
    },
  );

  rule.invalid(
    "reports schema compilers inside function bodies",
    `
      import { Schema } from "effect";

      const User = Schema.Struct({ name: Schema.String });

      export const parseUser = (input: unknown) => Schema.decodeUnknownEffect(User)(input);
    `,
    (output) => {
      assert.match(output, /Hoist Schema\.decodeUnknownEffect/);
    },
  );

  rule.valid(
    "allows parameter-dependent schemas, underscore/dollar params, and dynamic keys",
    `
      import { Schema } from "effect";

      export const parseWithParams = (
        _schema: Schema.Top,
        $schema: Schema.Top,
        options: { schema: Schema.Top },
        item: Schema.Top,
        decodeSync: "String",
        input: unknown,
      ) => [
        Schema.decodeUnknownEffect(_schema)(input),
        Schema.decodeUnknownEffect($schema)(input),
        Schema.decodeUnknownEffect(options.schema)(input),
        Schema.decodeUnknownEffect(Schema.Array(item))(input),
        Schema.decodeUnknownEffect(Schema.Struct({ field: item }))(input),
        Schema[decodeSync],
      ];
    `,
  );

  rule.invalid(
    "reports inline schema literals as high confidence findings",
    `
      import { Schema } from "effect";

      export const parseUser = (input: unknown) =>
        Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }))(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.invalid(
    "reports an inline schema with a chained check",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const parse = (input: unknown) =>
        Schema.decodeUnknownSync(
          Schema.Struct({ a: Schema.String.check(Schema.isMinLength(1)) }),
        )(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.invalid(
    "reports an inline schema with a chained annotate",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const parse = (input: unknown) =>
        Schema.decodeUnknownSync(
          Schema.Struct({ a: Schema.Number.annotate({ title: "Count" }) }),
        )(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.invalid(
    "reports an inline schema with a static object spread",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const parse = (input: unknown) =>
        Schema.decodeUnknownSync(
          Schema.Struct({ ...Base.fields, b: Schema.String }),
        )(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.invalid(
    "reports an inline schema with a chained check nested in optionalKey and fromJsonString",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const parse = (input: unknown) =>
        Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ a: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))) }),
          ),
        )(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.invalid(
    "reports an inline schema with a chained check at the root",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const parse = (input: unknown) =>
        Schema.decodeUnknownSync(
          Schema.String.check(Schema.isMinLength(1)),
        )(input);
    `,
    (output) => {
      assert.match(output, /inline schema literal and the compiled function/);
    },
  );

  rule.valid(
    "allows capitalized parameters and function-local bindings",
    `
      import { Schema } from "effect";

      const Base = Schema.Struct({ id: Schema.String });

      export const direct = (Input: typeof Schema.String, x: string) =>
        Schema.decodeSync(Input)(x);
      export const destructured = ({ Input }: { Input: typeof Schema.String }, x: string) =>
        Schema.decodeSync(Input)(x);
      export const nested = (Input: typeof Schema.String, x: unknown) =>
        Schema.decodeUnknownSync(Schema.Struct({ a: Schema.optionalKey(Input) }))(x);
      export const chained = (Input: typeof Schema.String, x: unknown) =>
        Schema.decodeUnknownSync(Schema.Struct({ a: Input.check(Schema.isMinLength(1)) }))(x);
      export const spread = (Input: typeof Base, x: unknown) =>
        Schema.decodeUnknownSync(Schema.Struct({ ...Input.fields, b: Schema.String }))(x);
      export const argument = (Min: number, x: unknown) =>
        Schema.decodeUnknownSync(Schema.String.check(Schema.isMinLength(Min)))(x);
      export const local = (make: () => typeof Schema.String, x: string) => {
        const Local = make();
        return Schema.decodeSync(Local)(x);
      };
      export const outer = (Input: typeof Schema.String) => (x: string) =>
        Schema.decodeSync(Input)(x);
    `,
  );

  rule.valid(
    "allows schemas built from calls on globals",
    `
      import { Schema } from "effect";

      export const isNow = (input: unknown) =>
        Schema.is(Schema.Struct({ at: Schema.Literal(Date.now()) }))(input);
    `,
  );

  rule.invalid(
    "reports a module-level schema that shares its name with another function's parameter",
    `
      import { Schema } from "effect";

      const Input = Schema.Struct({ id: Schema.String });

      export const other = (Input: string) => Input;
      export const parse = (x: unknown) => Schema.decodeUnknownSync(Input)(x);
    `,
  );
});

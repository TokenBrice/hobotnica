import { ModelSelection, ThreadId, TrimmedNonEmptyString } from "@hobotnica/contracts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  const tool = Tool.make("sample", {
    parameters: Schema.Struct({
      appearance: Schema.optional(Schema.Literals(["light", "dark", "system"])),
      version: Schema.optional(Schema.Literal(1)),
    }),
  });
  collect(advertisedJsonSchema(tool));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const decodeModelSelection = Schema.decodeSync(ModelSelection);

it("advertises annotated transformed fields and both model selection option forms", () => {
  const tool = Tool.make("model", {
    parameters: Schema.Struct({
      threadId: Schema.optional(ThreadId.annotate({ description: "Current thread." })),
      label: TrimmedNonEmptyString.annotate({ description: "Short label." }),
      modelSelection: ModelSelection,
    }),
  });
  expect(advertisedJsonSchema(tool).properties).toMatchObject({
    threadId: { type: "string", description: "Current thread." },
    label: { type: "string", description: "Short label." },
    modelSelection: {
      type: "object",
      required: ["model"],
      properties: {
        provider: { type: "string" },
        instanceId: { type: "string" },
        model: { type: "string" },
        options: {
          anyOf: [
            {
              type: "array",
              items: {
                properties: {
                  id: { type: "string" },
                  value: {
                    anyOf: [{ type: "string" }, { type: "boolean" }],
                  },
                },
              },
            },
            { type: "object" },
          ],
        },
      },
    },
  });
  expect(
    decodeModelSelection({
      provider: "claude",
      model: "opus",
      options: { effort: "high", fast: true },
    }),
  ).toEqual({
    instanceId: "claude",
    model: "opus",
    options: [
      { id: "effort", value: "high" },
      { id: "fast", value: true },
    ],
  });
});

it("advertises a description annotated inside an optional key", () => {
  const tool = Tool.make("choices", {
    parameters: Schema.Struct({
      flag: Schema.optionalKey(Schema.Boolean.annotate({ description: "A boolean flag." })),
      choice: Schema.optionalKey(
        Schema.Literals(["a", "b"]).annotate({ description: "Two choices." }),
      ),
    }),
  });
  const properties = advertisedJsonSchema(tool).properties as {
    flag: { description: string };
    choice: { description: string };
  };
  expect(properties.flag.description).toBe("A boolean flag.");
  expect(properties.choice.description).toBe("Two choices.");
});

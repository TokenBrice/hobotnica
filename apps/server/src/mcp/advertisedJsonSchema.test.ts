import {
  ModelSelection,
  OrchestratorMcpTargetOptions,
  ThreadId,
  TrimmedNonEmptyString,
} from "@hobotnica/contracts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

it("drops JSON noise, merges tagged unions, and distinguishes explicit null from omission", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.String),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
          Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
        ]),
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
  expect(advertisedJsonSchema(tool).properties).toMatchObject({
    version: { type: "number", description: "Only 1." },
  });
});

it("names the only accepted value of a boolean literal argument", () => {
  const update = PullRequestsToolkit.tools.pull_request_update;
  const decode = Schema.decodeUnknownSync(update.parametersSchema);
  expect(advertisedJsonSchema(update).properties).toMatchObject({
    updateBranch: { type: "boolean", description: "Only true." },
  });
  expect(decode({ updateBranch: true })).toEqual({ updateBranch: true });
  expect(() => decode({ updateBranch: false })).toThrow();
});

const queue = ThreadToolkit.tools.hobotnica_queue;
const decodeQueue = Schema.decodeUnknownSync(queue.parametersSchema);

it("allows a queue reorder to explicitly move a run to the end", () => {
  const input = { action: "reorder", queuedRunId: "run-1", beforeRunId: null };
  expect(decodeQueue(input)).toEqual(input);
  expect(advertisedJsonSchema(queue).properties).toMatchObject({
    beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
    queuedRunId: { type: "string" },
  });
});

it("advertises annotated transformed fields", () => {
  const tool = Tool.make("model", {
    parameters: Schema.Struct({
      threadId: Schema.optional(ThreadId.annotate({ description: "Current thread." })),
      label: TrimmedNonEmptyString.annotate({ description: "Short label." }),
    }),
  });
  expect(advertisedJsonSchema(tool).properties).toMatchObject({
    threadId: { type: "string", description: "Current thread." },
    label: { type: "string", description: "Short label." },
  });
});

const decodeModelSelection = Schema.decodeSync(ModelSelection);

it("advertises the canonical model pair and both option forms while decoding legacy selections", () => {
  const selection = {
    type: "object",
    required: ["instanceId", "model"],
    properties: {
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
  };
  for (const tool of [
    ThreadToolkit.tools.hobotnica_thread_configure,
    ProjectToolkit.tools.hobotnica_thread_launch,
  ]) {
    const properties = advertisedJsonSchema(tool).properties;
    expect(properties).toMatchObject({ modelSelection: selection });
    expect(properties).not.toHaveProperty("modelSelection.properties.provider");
  }
  expect(
    advertisedJsonSchema(ProjectToolkit.tools.hobotnica_project_update).properties,
  ).toMatchObject({
    defaultModelSelection: { anyOf: [selection, { type: "null" }] },
  });
  expect(() => decodeModelSelection({ model: "opus" })).toThrow();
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

it("advertises contract schemas annotated with MCP_ADVERTISED_SCHEMA_KEY using the override", () => {
  const tool = Tool.make("delegate_example", {
    parameters: Schema.Struct({
      options: Schema.optional(OrchestratorMcpTargetOptions),
    }),
  });
  const decode = Schema.decodeUnknownSync(OrchestratorMcpTargetOptions);
  expect(advertisedJsonSchema(tool).properties).toEqual({
    options: {
      type: "object",
      additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
    },
  });
  expect(decode({ effort: "high", fast: true })).toEqual([
    { id: "effort", value: "high" },
    { id: "fast", value: true },
  ]);
  expect(decode([{ id: "effort", value: "low" }])).toEqual([{ id: "effort", value: "low" }]);
});

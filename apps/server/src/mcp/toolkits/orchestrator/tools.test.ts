import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import * as Predicate from "effect/Predicate";

import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./tools.ts";

const descriptionAt = (schema: unknown, path: ReadonlyArray<string>): string => {
  let node: unknown = schema;
  for (const key of path) node = Predicate.isObject(node) ? node[key] : undefined;
  const description = Predicate.isObject(node) ? node.description : undefined;
  if (typeof description !== "string") throw new Error(`no description at ${path.join(".")}`);
  return description;
};

it("does not promise idempotent wave creation without a retry key", () => {
  const tool = OrchestratorToolkit.tools.delegate_wave;
  expect(Context.get(tool.annotations, Tool.Idempotent)).toBe(false);
  expect(tool.description).toContain("clientRequestId");
});

// Oversized page sizes clamp on decode, so the schema has no `maximum`; Codex also drops
// bounds from its TypeScript view. The description is the only place a model sees a limit.
it("states hobotnica_thread_read page size limits in the parameter descriptions", () => {
  const schema = Tool.getJsonSchema(OrchestratorToolkit.tools.hobotnica_thread_read) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const limits = { limit: "100", runLimit: "50", maxCharsPerItem: "20000" };
  for (const [name, maximum] of Object.entries(limits)) {
    expect(schema.properties[name]?.description, name).toContain(maximum);
  }
});

it("refuses a hobotnica_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.hobotnica_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("does not register create_threads and describes delegate_task for Fleet child work", () => {
  expect(Object.keys(OrchestratorToolkit.tools)).not.toContain("create_threads");
  expect(OrchestratorToolkit.tools.delegate_task.description).toContain("Fleet");
  expect(OrchestratorToolkit.tools.delegate_task.description).toContain(
    "spawn, test, or delegate work",
  );
});

it("advertises that task_resume resumes a paused task only", () => {
  expect(OrchestratorToolkit.tools.task_resume.description).toBe(
    "Continue your paused child in its original session. Resumes a paused task only.",
  );
});

// `tools/list` sends `advertisedJsonSchema`, not `Tool.getJsonSchema`: a description that only
// the latter renders never reaches a model.
it("describes delegate wake, continuation, role, task and roster options on the advertised schema", () => {
  const direct = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_task);
  const wave = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_wave);
  const seat = ["properties", "tasks", "items", "properties"] as const;
  const continuations = [
    descriptionAt(direct, ["properties", "maxAutoContinuations"]),
    descriptionAt(wave, ["properties", "maxAutoContinuations"]),
  ];
  for (const description of continuations) {
    for (const token of [
      "0 to 2",
      "when resumable",
      "Default 1",
      "0 disables request-limit continuations",
    ]) {
      expect(description, token).toContain(token);
    }
  }

  const wakeGroup = descriptionAt(direct, ["properties", "wakeGroup"]);
  expect(wakeGroup).toContain("before any settles");
  expect(wakeGroup).toContain("max 100");

  const roles = [
    descriptionAt(direct, ["properties", "role"]),
    descriptionAt(wave, [...seat, "role"]),
  ];
  for (const role of roles) {
    expect(role).toContain("(except general)");
    expect(role).toContain("where the driver enforces it");
  }
  for (const task of [
    descriptionAt(direct, ["properties", "task"]),
    descriptionAt(wave, [...seat, "task"]),
  ]) {
    expect(task).toContain("cap the final report");
  }

  for (const field of ["brief", "seatBriefs"]) {
    const description = descriptionAt(wave, ["properties", field]);
    expect(description, field).toMatch(/^Roster only/);
    expect(description, field).not.toContain("cap the final report");
  }

  const maxParallel = descriptionAt(wave, ["properties", "maxParallel"]);
  expect(maxParallel).toContain("Omit to run all seats");
  expect(maxParallel).toContain("maxConcurrent");

  const wakePolicy = descriptionAt(wave, ["properties", "wakePolicy"]);
  for (const token of ["first_failure_or_all", "max 20", "the roster's policy, else all_settled"]) {
    expect(wakePolicy, token).toContain(token);
  }

  expect(descriptionAt(direct, ["properties", "mode"])).toContain(
    "A question or approval ends the wait.",
  );
  expect(descriptionAt(direct, ["properties", "timeoutMs"])).toContain(
    "A timeout does not cancel the child.",
  );
  expect(descriptionAt(direct, ["properties", "runtimeMode"])).toContain(
    "Narrow modes pause for human approval",
  );
});

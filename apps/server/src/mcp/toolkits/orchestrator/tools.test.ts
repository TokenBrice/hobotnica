import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { OrchestratorToolkit } from "./tools.ts";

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

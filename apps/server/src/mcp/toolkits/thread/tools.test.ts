import { expect, it } from "@effect/vitest";

import { ThreadToolkit } from "./tools.ts";

it("restricts hobotnica_thread_transfer(action:fork) to explicit user fork requests", () => {
  const description = ThreadToolkit.tools.hobotnica_thread_transfer.description ?? "";
  expect(description).toContain("ONLY when the user explicitly asks to fork or branch");
  expect(description).toContain("delegate_task");
  expect(description).toContain("never `fork`");
});

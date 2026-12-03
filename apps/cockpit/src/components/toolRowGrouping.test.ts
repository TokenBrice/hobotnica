import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { groupToolRuns } from "./toolRowGrouping.ts";

interface Entry {
  readonly id: string;
  readonly row: WireOrchestrationV2ProjectedTurnItem | null;
}

const row = (id: string, item: Record<string, unknown>, sourceThreadId = "thread:a"): Entry => ({
  id,
  row: {
    position: 0,
    visibility: "local",
    sourceThreadId,
    sourceItemId: id,
    item: { id, runId: "run:a", status: "completed", ...item },
  } as unknown as WireOrchestrationV2ProjectedTurnItem,
});

const message = (id: string): Entry => ({ id, row: null });

/** Ids, with each folded group as a nested list. */
function group(entries: ReadonlyArray<Entry>) {
  return groupToolRuns(
    entries,
    (entry) => entry.row,
    (run) => run.map((entry) => entry.id),
  ).map((entry) => (Array.isArray(entry) ? entry : entry.id));
}

describe("groupToolRuns", () => {
  it("folds todo lists and finished reasoning with tool rows", () => {
    expect(
      group([
        row("todo", { type: "todo_list" }),
        row("think", { type: "reasoning", streaming: false }),
        row("search", { type: "file_search" }),
        message("reply"),
      ]),
    ).toEqual([["todo", "think", "search"], "reply"]);
  });

  it("keeps streaming reasoning out of a group and splits the rows around it", () => {
    expect(
      group([
        row("a", { type: "file_change" }),
        row("b", { type: "web_search" }),
        row("live", { type: "reasoning", streaming: true }),
        row("c", { type: "todo_list" }),
      ]),
    ).toEqual([["a", "b"], "live", "c"]);
  });

  it("never spans two runs or two source threads", () => {
    expect(
      group([
        row("a1", { type: "file_search" }),
        row("a2", { type: "file_search" }),
        row("b1", { type: "file_search", runId: "run:b" }),
        row("b2", { type: "file_search", runId: "run:b" }),
        row("c1", { type: "file_search", runId: "run:b" }, "thread:c"),
      ]),
    ).toEqual([["a1", "a2"], ["b1", "b2"], "c1"]);
  });

  it("leaves failed commands and unfinished rows as plain entries", () => {
    expect(
      group([
        row("ok", { type: "command_execution", exitCode: 0 }),
        row("failed", { type: "command_execution", exitCode: 1 }),
        row("running", { type: "file_search", status: "in_progress" }),
        row("lone", { type: "file_search" }),
      ]),
    ).toEqual(["ok", "failed", "running", "lone"]);
  });
});

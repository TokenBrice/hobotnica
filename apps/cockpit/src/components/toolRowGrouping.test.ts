import type { WireOrchestrationV2ProjectedTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { groupToolRuns } from "./toolRowGrouping.ts";

interface Entry {
  readonly id: string;
  readonly row: WireOrchestrationV2ProjectedTurnItem | null;
  readonly isNarration?: boolean;
}

const row = (
  id: string,
  item: Record<string, unknown>,
  sourceThreadId = "thread:a",
  isNarration = false,
): Entry => ({
  id,
  isNarration,
  row: {
    position: 0,
    visibility: "local",
    sourceThreadId,
    sourceItemId: id,
    item: { id, runId: "run:a", status: "completed", ...item },
  } as unknown as WireOrchestrationV2ProjectedTurnItem,
});

const narration = (
  id: string,
  item: Record<string, unknown> = {},
  sourceThreadId = "thread:a",
): Entry =>
  row(
    id,
    { type: "assistant_message", text: "Checking...", streaming: false, ...item },
    sourceThreadId,
    true,
  );

const message = (id: string): Entry => ({ id, row: null });

/** Ids, with each folded group as a nested list. */
function group(entries: ReadonlyArray<Entry>, expandedTools?: ReadonlySet<string>) {
  return groupToolRuns(
    entries,
    (entry) => (entry.isNarration ? null : entry.row),
    (run) => run.map((entry) => entry.id),
    expandedTools,
    (entry) => (entry.isNarration ? entry.row : null),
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

  it("bridges plain completed mid-turn narration between tool rows in chronological order", () => {
    expect(
      group([
        row("t1", { type: "file_search" }),
        narration("n1"),
        row("t2", { type: "command_execution", exitCode: 0 }),
        narration("n2"),
        row("t3", { type: "file_change" }),
        message("final"),
      ]),
    ).toEqual([["t1", "n1", "t2", "n2", "t3"], "final"]);
  });

  it("flushes leading or trailing narration out cleanly without swallowing it", () => {
    expect(
      group([
        narration("lead"),
        row("t1", { type: "file_search" }),
        narration("trail-after-one"),
        message("reply"),
      ]),
    ).toEqual(["lead", "t1", "trail-after-one", "reply"]);

    expect(
      group([
        row("t1", { type: "file_search" }),
        row("t2", { type: "file_change" }),
        narration("trail-after-group"),
        message("reply"),
      ]),
    ).toEqual([["t1", "t2"], "trail-after-group", "reply"]);
  });

  it("never bridges final_answer, streaming, attached, cross-run, or stop-marked narration", () => {
    expect(
      group([
        row("t1", { type: "file_search" }),
        narration("final-phase", { phase: "final_answer" }),
        row("t2", { type: "file_search" }),
      ]),
    ).toEqual(["t1", "final-phase", "t2"]);

    expect(
      group([
        row("t1", { type: "file_search" }),
        narration("live", { streaming: true }),
        row("t2", { type: "file_search" }),
      ]),
    ).toEqual(["t1", "live", "t2"]);

    expect(
      group([
        row("t1", { type: "file_search" }),
        narration("with-att", { attachments: [{ id: "att-1" }] }),
        row("t2", { type: "file_search" }),
      ]),
    ).toEqual(["t1", "with-att", "t2"]);

    expect(
      group([
        row("t1", { type: "file_search", runId: "run:a" }),
        narration("other-run", { runId: "run:b" }),
        row("t2", { type: "file_search", runId: "run:a" }),
      ]),
    ).toEqual(["t1", "other-run", "t2"]);

    expect(
      group(
        [
          row("t1", { type: "file_search" }),
          narration("stop-row"),
          row("t2", { type: "file_search" }),
        ],
        new Set(["tool-group:thread:a:stop-row"]),
      ),
    ).toEqual(["t1", "stop-row", "t2"]);
  });
});

import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { sourceText } from "../../i18n/index.ts";
import { buildDelegationWaveLookups } from "../../state/fleetDelegationFolding.ts";
import {
  batchDisplayEntries,
  buildDisplayEntries,
  classifyNarration,
  computePlanDeltaLabels,
  computeRecoveredFailureKeys,
  createEntryReuse,
  createLayoutSelector,
  entryContainsRowKey,
  resolveSpacingClass,
  sameDisplayEntry,
  summarizeToolGroup,
  type TimelineDisplayEntry,
} from "./timelineRows.ts";

type Row = WireOrchestrationV2ProjectedTurnItem;

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:05.000Z";

const row = (id: string, ordinal: number, item: Record<string, unknown>): Row =>
  ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: "t",
    sourceItemId: id,
    item: {
      id,
      threadId: "t",
      runId: "run-1",
      ordinal,
      status: "completed",
      startedAt: T0,
      completedAt: T1,
      updatedAt: T1,
      ...item,
    },
  }) as unknown as Row;

const user = (id: string, ordinal: number) =>
  row(id, ordinal, { type: "user_message", text: "Go", attachments: [] });
const command = (id: string, ordinal: number, item: Record<string, unknown> = {}) =>
  row(id, ordinal, { type: "command_execution", input: `run ${id}`, exitCode: 0, ...item });
const answer = (id: string, ordinal: number, item: Record<string, unknown> = {}) =>
  row(id, ordinal, {
    type: "assistant_message",
    text: "Done",
    attachments: [],
    streaming: false,
    ...item,
  });

const runs = (status: string): ReadonlyMap<string, WireOrchestrationV2Run> =>
  new Map([["run-1", { id: "run-1", status } as unknown as WireOrchestrationV2Run]]);

type BuildInput = Parameters<typeof buildDisplayEntries>[0];

const build = (rows: ReadonlyArray<Row>, input: Partial<BuildInput> = {}) => {
  const runsById = input.runsById ?? runs("completed");
  return buildDisplayEntries({
    layoutRows: rows,
    waveByTurnItemId: new Map(),
    delegationWaveLookups: buildDelegationWaveLookups([]),
    narrationKeys: classifyNarration(rows),
    planDeltaByKey: new Map(),
    recoveredFailureKeys: computeRecoveredFailureKeys(rows, runsById),
    runsById,
    groupingStops: new Set(),
    showRawDelegationTools: false,
    narrativeFocus: true,
    foldFinishedTurns: true,
    toolGroups: new WeakMap(),
    ...input,
  });
};

const keys = (entries: ReadonlyArray<TimelineDisplayEntry>) => entries.map((entry) => entry.key);

const TURN = [user("u", 1), command("a", 2), command("b", 3), answer("z", 4)];

describe("buildDisplayEntries", () => {
  it("rolls a finished turn into one ledger ahead of its answer", () => {
    const entries = build(TURN);
    expect(keys(entries)).toEqual(["t:u", "turn-ledger:tool-group:t:a", "t:z"]);
    const ledger = entries[1]!;
    expect(ledger.kind === "turn_ledger" && ledger.durationMs).toBe(5_000);
    expect(entryContainsRowKey(ledger, "t:b")).toBe(true);
    expect(entryContainsRowKey(ledger, "t:z")).toBe(false);
  });

  it("keeps work outside a ledger while its run is active or a failure is unrecovered", () => {
    expect(keys(build(TURN, { runsById: runs("running") }))).toEqual([
      "t:u",
      "tool-group:t:a",
      "t:z",
    ]);
    const failed = [user("u", 1), command("a", 2, { exitCode: 1 }), command("b", 3), TURN[3]!];
    expect(
      keys(build(failed, { recoveredFailureKeys: new Set() })).some((key) =>
        key.startsWith("turn-ledger:"),
      ),
    ).toBe(false);
  });

  it("leaves every row alone when grouping is off", () => {
    expect(
      keys(
        build(TURN, {
          showRawDelegationTools: true,
          narrativeFocus: false,
          foldFinishedTurns: false,
        }),
      ),
    ).toEqual(["t:u", "t:a", "t:b", "t:z"]);
  });

  it("keeps an unchanged tool group by identity across rebuilds", () => {
    const toolGroups: BuildInput["toolGroups"] = new WeakMap();
    const first = build(TURN, { toolGroups, foldFinishedTurns: false });
    const second = build([...TURN, user("u2", 5)], { toolGroups, foldFinishedTurns: false });
    expect(first[1]!.kind).toBe("tool_group");
    expect(second[1]).toBe(first[1]);
  });
});

describe("identity reuse", () => {
  it("reuses equal entries and the whole list when nothing changed", () => {
    const reuse = createEntryReuse();
    const toolGroups: BuildInput["toolGroups"] = new WeakMap();
    const held = reuse(build(TURN, { toolGroups }));
    expect(reuse(build(TURN, { toolGroups }))).toBe(held);

    const grown = reuse(build([...TURN, user("u2", 5)], { toolGroups }));
    expect(grown).not.toBe(held);
    expect(grown.slice(0, held.length).every((entry, index) => entry === held[index])).toBe(true);
  });

  it("replaces an entry whose row changed", () => {
    const reuse = createEntryReuse();
    const toolGroups: BuildInput["toolGroups"] = new WeakMap();
    const held = reuse(build(TURN, { toolGroups }));
    const changed = [...TURN.slice(0, 3), answer("z", 4, { text: "Changed" })];
    const next = reuse(build(changed, { toolGroups }));
    expect(sameDisplayEntry(held[2]!, next[2]!)).toBe(false);
    expect(next[1]).toBe(held[1]);
  });

  it("holds the layout while only the streaming tail's text changes", () => {
    const select = createLayoutSelector();
    const prefix = TURN.slice(0, 3);
    const live = (text: string, streaming = true) =>
      answer("z", 4, { text, streaming, status: streaming ? "running" : "completed" });
    const layout = select([...prefix, live("Par")]);
    expect(select([...prefix, live("Partial")])).toBe(layout);

    const settled = [...prefix, live("Partial", false)];
    expect(select(settled)).toBe(settled);
    const editedPrefix = [user("u", 1), ...settled.slice(1)];
    expect(select(editedPrefix)).toBe(editedPrefix);
  });
});

describe("row classification", () => {
  it("treats text before later work as narration and the last answer as final", () => {
    const rows = [user("u", 1), answer("n", 2), command("a", 3), answer("z", 4)];
    expect([...classifyNarration(rows)]).toEqual(["t:n"]);
  });

  it("recovers a failure only through a later pass or a clean conclusion", () => {
    const failed = command("a", 1, { input: "vp  test", exitCode: 1 });
    const passed = command("b", 2, { input: "vp test" });
    const active = runs("running");
    expect([...computeRecoveredFailureKeys([failed, passed], active)]).toEqual(["t:a"]);
    expect(computeRecoveredFailureKeys([passed, failed], active).size).toBe(0);
    expect([...computeRecoveredFailureKeys([failed, answer("z", 3)], runs("completed"))]).toEqual([
      "t:a",
    ]);
  });

  it("labels a plan's creation and its progress", () => {
    const plan = (id: string, ordinal: number, statuses: ReadonlyArray<string>) =>
      row(id, ordinal, {
        type: "todo_list",
        planId: "p",
        steps: statuses.map((status, index) => ({
          id: `s${index}`,
          text: `Step ${index}`,
          status,
        })),
      });
    const labels = computePlanDeltaLabels(
      [
        plan("p1", 1, ["running", "pending"]),
        plan("p2", 2, ["completed", "running"]),
        plan("p3", 3, ["completed", "completed"]),
      ],
      sourceText,
    );
    expect([...labels.values()]).toEqual([
      "Plan created · 2 steps",
      "Plan · ✓ Step 0 → ◉ Step 1",
      "Plan completed · 2/2",
    ]);
  });

  it("summarizes edits by distinct file and separates recovered failures", () => {
    const edit = (id: string, ordinal: number) =>
      row(id, ordinal, { type: "file_change", fileName: "/repo/a.ts", additions: 2, deletions: 1 });
    const failed = command("c", 3, { exitCode: 1 });
    const rows = [edit("a", 1), edit("b", 2), failed];
    expect(summarizeToolGroup(rows, sourceText)).toMatchObject({
      label: "Edited 1 · 1 cmd",
      hasFailure: true,
      additions: 4,
      deletions: 2,
      editedFileChips: [{ path: "/repo/a.ts", base: "a.ts", rowKey: "t:a" }],
    });
    expect(summarizeToolGroup(rows, sourceText, new Set(["t:c"]))).toMatchObject({
      hasFailure: false,
      recoveredFailureCount: 1,
    });
  });
});

describe("batchDisplayEntries", () => {
  const entries = [user("u", 30), command("a", 31), command("b", 32), answer("z", 33)].map(
    (entry): TimelineDisplayEntry => ({
      kind: "row",
      key: `t:${entry.sourceItemId}`,
      row: entry,
      isNarration: false,
      planDeltaLabel: undefined,
    }),
  );

  it("splits on ordinal boundaries and spaces each batch from the entry before it", () => {
    expect(
      batchDisplayEntries(entries, 0).map((batch) => [
        batch.key,
        keys(batch.entries),
        batch.firstSpacing,
      ]),
    ).toEqual([
      ["t:0:0", ["t:u", "t:a"], ""],
      ["t:1:0", ["t:b", "t:z"], resolveSpacingClass(entries[2]!, entries[1])],
    ]);
  });

  it("keeps batch keys when earlier entries are hidden", () => {
    const batches = batchDisplayEntries(entries, 1);
    expect(batches.map((batch) => batch.key)).toEqual(["t:0:0", "t:1:0"]);
    expect(batches[0]!.firstSpacing).toBe("");
  });
});

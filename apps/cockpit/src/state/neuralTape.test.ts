import type {
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  NEURAL_TAPE_CAPACITY,
  appendNeuralTapeSample,
  applyNeuralTapeFrame,
  computeSeatFlatlineMs,
  deriveShellPosture,
  neuralTapeSampleFromTelemetry,
  parseWorkspaceDiffStat,
  seedNeuralTapeFromWorkingSet,
  type NeuralTapeSample,
} from "./neuralTape.ts";

function telemetry(
  key: string,
  overrides: Partial<WireSubagentTelemetryEntry> = {},
): WireSubagentTelemetryEntry {
  return {
    key,
    subagentId: key,
    owningThreadId: "thread-1",
    parentThreadId: null,
    childThreadId: null,
    providerInstanceId: null,
    providerDriver: null,
    model: null,
    cwd: "/repo",
    role: null,
    origin: "app_owned",
    phase: "thinking",
    title: null,
    waveId: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    planProgress: null,
    tokenUsage: null,
    startedAtMs: 1_000,
    completedAtMs: null,
    updatedAtMs: 2_000,
    nativeSessionId: null,
    projectName: null,
    pendingActions: [],
    workingSet: [],
    ...overrides,
  };
}

const at = (atMs: number, kind: NeuralTapeSample["kind"] = "tool"): NeuralTapeSample => ({
  kind,
  intensity: 0.5,
  atMs,
});

describe("neuralTape ring buffer", () => {
  it("appends immutably, caps at 24 samples, drops stale samples, and replaces same-instant ones", () => {
    let tape = appendNeuralTapeSample(undefined, at(1));
    const first = tape;
    for (let index = 2; index <= 30; index += 1) tape = appendNeuralTapeSample(tape, at(index));
    expect(first).toEqual([at(1)]);
    expect(tape).toHaveLength(NEURAL_TAPE_CAPACITY);
    expect(tape[0]?.atMs).toBe(7);
    expect(tape.at(-1)?.atMs).toBe(30);

    expect(appendNeuralTapeSample(tape, at(12))).toBe(tape);
    expect(appendNeuralTapeSample(tape, at(30))).toBe(tape);
    const replaced = appendNeuralTapeSample(tape, at(30, "error"));
    expect(replaced).toHaveLength(NEURAL_TAPE_CAPACITY);
    expect(replaced.at(-1)?.kind).toBe("error");
    expect(appendNeuralTapeSample([], { kind: "edit", intensity: 4, atMs: 1 })[0]?.intensity).toBe(
      1,
    );
  });

  it("classifies telemetry into gate, error, edit, read, tool, and idle samples", () => {
    const kindOf = (overrides: Partial<WireSubagentTelemetryEntry>) =>
      neuralTapeSampleFromTelemetry(telemetry("seat", overrides)).kind;
    expect(kindOf({ phase: "failed", activeToolName: "Edit" })).toBe("error");
    expect(kindOf({ phase: "awaiting_approval" })).toBe("gate");
    expect(kindOf({ phase: "tool_running", activeToolName: "apply_patch" })).toBe("edit");
    expect(kindOf({ phase: "tool_running", activeToolName: "Grep" })).toBe("read");
    expect(kindOf({ phase: "tool_running", activeToolName: "Bash" })).toBe("tool");
    expect(kindOf({ phase: "completed" })).toBe("idle");
    expect(kindOf({ workingSet: [{ path: "a.ts", op: "write", at: 1_999, source: "push" }] })).toBe(
      "edit",
    );
    expect(neuralTapeSampleFromTelemetry(telemetry("seat")).atMs).toBe(2_000);
  });

  it("seeds from working-set timestamps and folds upsert, snapshot, and remove frames", () => {
    const seeded = seedNeuralTapeFromWorkingSet([
      { path: "b.ts", op: "read", at: 300, source: "push" },
      { path: "a.ts", op: "edit", at: 100, source: "push" },
      { path: "c.ts", op: "exec", at: 200, source: "push" },
    ]);
    expect(seeded.map((sample) => [sample.kind, sample.atMs])).toEqual([
      ["edit", 100],
      ["tool", 200],
      ["read", 300],
    ]);

    const seat = telemetry("seat-a", {
      updatedAtMs: 500,
      workingSet: [{ path: "a.ts", op: "edit", at: 100, source: "push" }],
    });
    const afterUpsert = applyNeuralTapeFrame(
      {},
      { type: "upsert", entries: [seat], serverTimeMs: 0 },
    );
    expect(afterUpsert["seat-a"]?.map((sample) => sample.atMs)).toEqual([100, 500]);
    expect(
      applyNeuralTapeFrame(afterUpsert, { type: "upsert", entries: [seat], serverTimeMs: 0 }),
    ).toBe(afterUpsert);

    const withPeer = applyNeuralTapeFrame(afterUpsert, {
      type: "upsert",
      entries: [telemetry("seat-b", { updatedAtMs: 600 })],
      serverTimeMs: 0,
    });
    expect(Object.keys(withPeer).toSorted()).toEqual(["seat-a", "seat-b"]);

    const snapshot = applyNeuralTapeFrame(withPeer, {
      type: "snapshot",
      entries: [{ ...seat, updatedAtMs: 700, phase: "failed" }],
      serverTimeMs: 0,
    });
    expect(Object.keys(snapshot)).toEqual(["seat-a"]);
    expect(snapshot["seat-a"]?.map((sample) => sample.kind)).toEqual(["edit", "edit", "error"]);

    const removed = applyNeuralTapeFrame(snapshot, {
      type: "remove",
      keys: ["seat-a"],
      serverTimeMs: 0,
    });
    expect(removed).toEqual({});
    expect(
      applyNeuralTapeFrame(removed, { type: "remove", keys: ["missing"], serverTimeMs: 0 }),
    ).toBe(removed);
  });
});

describe("seat telemetry helpers", () => {
  it("computes flatline duration only from finite activity stamps", () => {
    expect(computeSeatFlatlineMs(1_000, 4_500)).toBe(3_500);
    expect(computeSeatFlatlineMs(5_000, 4_500)).toBe(0);
    expect(computeSeatFlatlineMs(null, 4_500)).toBeNull();
    expect(computeSeatFlatlineMs(undefined, 4_500)).toBeNull();
    expect(computeSeatFlatlineMs(Number.NaN, 4_500)).toBeNull();
  });

  it("parses git diff --stat summaries and rejects truncated or empty stats", () => {
    expect(
      parseWorkspaceDiffStat(
        " src/a.ts | 400 +++++\n src/b.ts | 100 --\n 3 files changed, 412 insertions(+), 88 deletions(-)",
      ),
    ).toEqual({ filesChanged: 3, additions: 412, deletions: 88 });
    expect(parseWorkspaceDiffStat(" 1 file changed, 1 insertion(+)")).toEqual({
      filesChanged: 1,
      additions: 1,
      deletions: 0,
    });
    expect(parseWorkspaceDiffStat(" 2 files changed, 5 deletions(-)")).toEqual({
      filesChanged: 2,
      additions: 0,
      deletions: 5,
    });
    expect(parseWorkspaceDiffStat(" src/a.ts | 400 +++++")).toBeNull();
    expect(parseWorkspaceDiffStat("")).toBeNull();
    expect(parseWorkspaceDiffStat(null)).toBeNull();
  });
});

describe("deriveShellPosture", () => {
  const thread = (overrides: Partial<WireOrchestrationV2ThreadShell>) =>
    overrides as WireOrchestrationV2ThreadShell;
  const write = (path: string) => [{ path, op: "write" as const, at: 1, source: "push" as const }];

  it("ranks collision over hazard over working over nominal", () => {
    const idle = { globalNeedsYouCount: 0, subagentTelemetryByKey: {}, shell: { threadsById: {} } };
    expect(deriveShellPosture(idle)).toBe("nominal");

    expect(
      deriveShellPosture({
        ...idle,
        shell: { threadsById: { t: thread({ activityRunStatus: "running" }) } },
      }),
    ).toBe("working");
    expect(deriveShellPosture({ ...idle, subagentTelemetryByKey: { a: telemetry("a") } })).toBe(
      "working",
    );

    const colliding = {
      a: telemetry("a", { workingSet: write("src/app.ts") }),
      b: telemetry("b", { workingSet: write("./src/app.ts") }),
    };
    expect(deriveShellPosture({ ...idle, globalNeedsYouCount: 2 })).toBe("hazard");
    expect(
      deriveShellPosture({ ...idle, globalNeedsYouCount: 2, subagentTelemetryByKey: colliding }),
    ).toBe("collision");
  });

  it("ignores finished seats and writes in separate checkouts", () => {
    const base = { globalNeedsYouCount: 0, shell: { threadsById: {} } };
    expect(
      deriveShellPosture({
        ...base,
        subagentTelemetryByKey: {
          a: telemetry("a", { workingSet: write("x.ts") }),
          b: telemetry("b", { workingSet: write("x.ts"), phase: "completed", completedAtMs: 9 }),
        },
      }),
    ).toBe("working");
    expect(
      deriveShellPosture({
        ...base,
        subagentTelemetryByKey: {
          a: telemetry("a", { workingSet: write("x.ts"), cwd: "/wt/a" }),
          b: telemetry("b", { workingSet: write("x.ts"), cwd: "/wt/b" }),
        },
      }),
    ).toBe("working");
  });
});

import type { WireSubagentTelemetryEntry } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it, vi } from "vite-plus/test";

import { sourceText } from "../i18n/index.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { makeProject, makeThreadShell, T0 } from "../testUtils/cockpitDataFixtures.ts";
import {
  appendDraftText,
  buildApprovalEntries,
  buildFileEntries,
  buildIndexedSeats,
  buildPaletteSections,
  findFirstEnabledIndex,
  parsePaletteQuery,
  resolveApprovalAnchor,
  sameStopBinding,
  type ApprovalResultEntry,
  type InspectableSeat,
  type QuickActionEntry,
} from "./paletteModes.ts";

function makeSeat(
  overrides: Partial<InspectableSeat> & { readonly key: string; readonly subagentId: string },
): InspectableSeat {
  return {
    key: overrides.key,
    owningThreadId: overrides.owningThreadId ?? "thread-1",
    subagentId: overrides.subagentId,
    childThreadId: overrides.childThreadId ?? null,
    origin: overrides.origin ?? "delegated",
    role: overrides.role ?? "Engineer",
    title: overrides.title ?? overrides.subagentId,
    rosterName: overrides.rosterName ?? null,
    waveId: overrides.waveId ?? null,
    providerDriver: overrides.providerDriver ?? "codex",
    providerInstanceId: overrides.providerInstanceId ?? "codex",
    model: overrides.model ?? "gpt-5.4",
    phase: overrides.phase ?? "thinking",
    workState: overrides.workState ?? "working",
    cwd: overrides.cwd ?? null,
    startedAtMs: overrides.startedAtMs ?? 1_000,
    updatedAtMs: overrides.updatedAtMs ?? 2_000,
    completedAtMs: overrides.completedAtMs ?? null,
    lastTurnActivityAtMs: overrides.lastTurnActivityAtMs ?? 2_000,
    activeToolName: overrides.activeToolName ?? null,
    currentActivityLabel: overrides.currentActivityLabel ?? null,
    latestSnippet: overrides.latestSnippet ?? null,
    pendingActions: overrides.pendingActions ?? [],
    tokenUsage: overrides.tokenUsage ?? null,
    workingSet: overrides.workingSet ?? [],
  } as InspectableSeat;
}

function makeApprovalEntry(id: string, payloadKey: string | null): ApprovalResultEntry {
  return {
    kind: "approval",
    id,
    row: {} as ApprovalResultEntry["row"],
    label: id,
    kindLabel: "APPROVAL",
    threadTitle: "Thread",
    projectTitle: null,
    inline:
      payloadKey === null
        ? null
        : {
            threadId: "thread-1",
            requestId: `req-${id}`,
            payloadKey,
          },
    critical: false,
    run: vi.fn(),
  };
}

function makeAction(id: string, disabled = false): QuickActionEntry {
  return {
    kind: "action",
    id,
    label: id,
    sourceLabel: id,
    keywords: "",
    icon: "plus",
    disabled,
    run: vi.fn(),
  };
}

describe("paletteModes", () => {
  it("parses verb sigils and strips only whole leading verb words", () => {
    expect(parsePaletteQuery("@reviewer")).toEqual({
      mode: "seats",
      term: "reviewer",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("!ap deploy")).toEqual({
      mode: "approvals",
      term: "deploy",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("!approve")).toEqual({
      mode: "approvals",
      term: "approve",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("#wave council")).toEqual({
      mode: "waves",
      term: "council",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("/src/App.tsx")).toEqual({
      mode: "files",
      term: "src/App.tsx",
      rosterOnly: false,
    });
    expect(parsePaletteQuery(">roster alpha: ship it")).toEqual({
      mode: "verbs",
      term: "alpha: ship it",
      rosterOnly: true,
    });
    expect(parsePaletteQuery(">stop wave")).toEqual({
      mode: "verbs",
      term: "stop wave",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("ctx alpha")).toEqual({
      mode: "context",
      term: "alpha",
      rosterOnly: false,
    });
    expect(parsePaletteQuery("ctxalpha")).toEqual({
      mode: "default",
      term: "ctxalpha",
      rosterOnly: false,
    });
  });

  it("keeps approval anchor across insertions and marks stale on removal or payload drift", () => {
    const first = makeApprovalEntry("approval:a", "sig-a");
    const second = makeApprovalEntry("approval:b", "sig-b");
    const initial = resolveApprovalAnchor(null, 1, [first]);
    expect(initial).toEqual({
      intentId: 1,
      entryId: "approval:a",
      payloadKey: "sig-a",
      stale: false,
    });

    // External insertion ahead of anchored entry keeps the original anchor intact.
    expect(resolveApprovalAnchor(initial, 1, [second, first])).toBe(initial);

    // Payload change marks stale and clears entryId so chords cannot fire on mutated payloads.
    const mutated = makeApprovalEntry("approval:a", "sig-a-v2");
    expect(resolveApprovalAnchor(initial, 1, [mutated])).toEqual({
      intentId: 1,
      entryId: null,
      payloadKey: null,
      stale: true,
    });

    // Removal marks stale.
    expect(resolveApprovalAnchor(initial, 1, [second])).toEqual({
      intentId: 1,
      entryId: null,
      payloadKey: null,
      stale: true,
    });

    // Fresh filter intent re-anchors to the current first entry.
    expect(resolveApprovalAnchor(initial, 2, [second])).toEqual({
      intentId: 2,
      entryId: "approval:b",
      payloadKey: "sig-b",
      stale: false,
    });
  });

  it("detects live write collisions per checkout scope and prioritizes live writers", () => {
    const writerA = makeSeat({
      key: "seat-a",
      subagentId: "a",
      title: "Alpha",
      cwd: "/repo/shared",
      workingSet: [
        { path: "src/app.ts", op: "edit", at: 100, source: "push" },
        { path: "src/app.ts", op: "read", at: 300, source: "push" },
      ],
    });
    const writerB = makeSeat({
      key: "seat-b",
      subagentId: "b",
      title: "Beta",
      cwd: "/repo/shared",
      workingSet: [{ path: "./src/app.ts", op: "write", at: 200, source: "push" }],
    });
    const isolatedWriter = makeSeat({
      key: "seat-c",
      subagentId: "c",
      title: "Gamma",
      cwd: "/repo/worktree-c",
      workingSet: [{ path: "src/other.ts", op: "edit", at: 500, source: "push" }],
    });
    const isolatedWriter2 = makeSeat({
      key: "seat-d",
      subagentId: "d",
      title: "Delta",
      cwd: "/repo/worktree-d",
      workingSet: [{ path: "src/other.ts", op: "edit", at: 400, source: "push" }],
    });

    const telemetry: Record<string, WireSubagentTelemetryEntry> = {
      [writerA.key]: writerA,
      [writerB.key]: writerB,
      [isolatedWriter.key]: isolatedWriter,
      [isolatedWriter2.key]: isolatedWriter2,
    };
    const indexed = buildIndexedSeats({
      mode: "files",
      nowMs: 5_000,
      subagentTelemetryByKey: telemetry,
    });
    const onInspectSeat = vi.fn();
    const files = buildFileEntries({
      mode: "files",
      parsedTerm: "",
      indexedSeats: indexed,
      onInspectSeat,
    });

    expect(files.map((file) => [file.path, file.collision, file.op])).toEqual([
      ["src/app.ts", true, "read"],
      ["src/other.ts", false, "edit"],
    ]);
    files[0]!.run();
    expect(onInspectSeat).toHaveBeenCalledWith(writerA);
  });

  it("computes section offsets and places destructive stop verbs last", () => {
    const sections = buildPaletteSections({
      mode: "verbs",
      isEmptyQuery: false,
      hasActiveThread: true,
      quickActions: [],
      threadActions: [],
      workspaceEntries: [],
      filteredActions: [],
      threadResults: [],
      seatEntries: [],
      approvalEntries: [],
      contextEntries: [],
      rosterEntries: [
        {
          kind: "roster",
          id: "roster:r1",
          roster: {
            id: "r1",
            name: "Council",
            keywords: ["council"],
            seats: [],
          } as never,
          source: "saved",
          recent: false,
          prompt: null,
          run: vi.fn(),
        },
      ],
      waveVerbEntries: {
        reviews: [makeAction("wave-review:1")],
        stops: [makeAction("wave-stop:1")],
      },
      waveEntries: [],
      fileEntries: [],
      t: sourceText,
    });

    expect(sections.map((section) => [section.label, section.offset])).toEqual([
      ["Wave Actions", 0],
      ["Rosters", 1],
      ["Stop Waves", 2],
    ]);
  });

  it("supports selection, stop-binding, and draft-text helpers", () => {
    expect(findFirstEnabledIndex([makeAction("a", true), makeAction("b", false)])).toBe(1);
    expect(findFirstEnabledIndex([makeAction("a", true)])).toBe(0);
    expect(
      sameStopBinding(
        { threadId: "t1", waveId: "w1", seatCount: 2, label: "W" },
        { threadId: "t1", waveId: "w1", seatCount: 2, label: "W" },
      ),
    ).toBe(true);
    expect(
      sameStopBinding(
        { threadId: "t1", waveId: "w1", seatCount: 2, label: "W" },
        { threadId: "t1", waveId: "w1", seatCount: 3, label: "W" },
      ),
    ).toBe(false);
    expect(appendDraftText("  ", "hello")).toBe("hello");
    expect(appendDraftText("existing  ", "next")).toBe("existing\n\nnext");
  });

  it("labels user-blocked background tasks as ACTION NEEDED and matches action/question queries", () => {
    const thread = makeThreadShell("thread-bg", {
      projectId: "proj-a",
      title: "Staging deploy",
      status: "waiting",
      pendingBackgroundTasks: [
        {
          taskId: "bg-sso",
          kind: "background_task",
          description: "Complete browser SSO",
          needsUserAction: true,
          needsUserActionAt: T0,
        },
      ],
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-a": makeProject({ id: "proj-a", title: "Hobotnica" }) },
      threadsById: { "thread-bg": thread },
    };
    const onRunApproval = vi.fn();
    const runQuery = (parsedTerm: string) =>
      buildApprovalEntries({
        mode: "approvals",
        parsedTerm,
        shell,
        activeProjection: null,
        inspectedProjection: null,
        onRunApproval,
        t: sourceText,
      });

    const entries = runQuery("action");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      label: "Complete browser SSO",
      kindLabel: "ACTION NEEDED",
      threadTitle: "Staging deploy",
      critical: false,
    });
    expect(runQuery("question")).toHaveLength(1);
    expect(runQuery("more")).toHaveLength(0);
    entries[0]!.run();
    expect(onRunApproval).toHaveBeenCalledWith(entries[0]!.row, false);
  });
});

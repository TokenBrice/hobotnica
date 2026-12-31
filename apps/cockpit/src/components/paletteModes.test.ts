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
  buildThreadResults,
  createStopWaveBinding,
  findFirstEnabledIndex,
  parsePaletteQuery,
  resolveApprovalAnchor,
  sameConfirmBinding,
  sameStopBinding,
  type ApprovalResultEntry,
  type InspectableSeat,
  type QuickActionEntry,
  type ReplaceChiefBinding,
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
          keyword: "council",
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
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "b"],
          label: "W",
        }),
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["b", "a"],
          label: "W",
        }),
      ),
    ).toBe(true);
    expect(
      sameStopBinding(
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "b"],
          label: "W",
        }),
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "c"],
          label: "W",
        }),
      ),
    ).toBe(false);
    expect(
      sameStopBinding(
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "b"],
          label: "W",
        }),
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: true,
          subagentIds: ["a", "b"],
          label: "W",
        }),
      ),
    ).toBe(false);
    expect(
      sameStopBinding(
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "b"],
          label: "W",
        }),
        createStopWaveBinding({
          threadId: "t1",
          waveId: "w1",
          durable: false,
          subagentIds: ["a", "b", "c"],
          label: "W",
        }),
      ),
    ).toBe(false);
    expect(appendDraftText("  ", "hello")).toBe("hello");
    expect(appendDraftText("existing  ", "next")).toBe("existing\n\nnext");
  });

  it("compares confirmations by kind, target, scope, and holder", () => {
    const replace: ReplaceChiefBinding = {
      kind: "replace-chief",
      threadId: "t1",
      scope: "global",
      holderId: "chief-g",
      holderTitle: "Fleet command",
    };
    const stop = createStopWaveBinding({
      threadId: "t1",
      waveId: "w1",
      durable: false,
      subagentIds: ["a"],
      label: "W",
    });
    expect(sameConfirmBinding(replace, { ...replace, holderTitle: "Renamed" })).toBe(true);
    expect(sameConfirmBinding(replace, { ...replace, holderId: "other" })).toBe(false);
    expect(sameConfirmBinding(replace, { ...replace, scope: "project" })).toBe(false);
    expect(sameConfirmBinding(replace, { ...replace, threadId: "t2" })).toBe(false);
    expect(sameConfirmBinding(replace, stop)).toBe(false);
    expect(sameConfirmBinding(stop, { ...stop })).toBe(true);
    expect(sameConfirmBinding(null, replace)).toBe(false);
  });

  it("finds Chiefs of Staff by role words and carries the scope on local and remote results", () => {
    const projectsById = { "proj-a": makeProject({ id: "proj-a", title: "Atlas" }) };
    const chiefGlobal = makeThreadShell("chief-g", {
      projectId: "proj-a",
      title: "Fleet lead",
      chiefOfStaffScope: "global",
    });
    const chiefProject = makeThreadShell("chief-p", {
      projectId: "proj-a",
      title: "Repo lead",
      chiefOfStaffScope: "project",
    });
    const plain = makeThreadShell("plain", { projectId: "proj-a", title: "Refactor" });
    const find = (trimmedQuery: string) =>
      buildThreadResults({
        trimmedQuery,
        threadsById: { "chief-g": chiefGlobal, "chief-p": chiefProject, plain },
        projectsById,
        activeRemoteData: null,
        t: sourceText,
      })
        .map((entry) => `${entry.threadId}:${entry.chiefOfStaffScope}`)
        .toSorted();

    expect(find("CoS")).toEqual(["chief-g:global", "chief-p:project"]);
    expect(find("chief of staff")).toEqual(["chief-g:global", "chief-p:project"]);
    expect(find("global")).toEqual(["chief-g:global"]);
    expect(find("project")).toEqual(["chief-p:project"]);
    expect(find("refactor")).toEqual(["plain:null"]);
    // Role words match from their start, so a fragment inside one finds nothing.
    expect(find("staf")).toEqual(["chief-g:global", "chief-p:project"]);
    expect(find("taff")).toEqual([]);

    const remote = buildThreadResults({
      trimmedQuery: "archive notes",
      threadsById: {},
      projectsById,
      activeRemoteData: {
        matches: [{ threadId: "chief-g", projectId: "proj-a", snippet: "archive notes" }],
        threads: [chiefGlobal],
      } as unknown as Parameters<typeof buildThreadResults>[0]["activeRemoteData"],
      t: sourceText,
    });
    expect(remote).toMatchObject([{ threadId: "chief-g", chiefOfStaffScope: "global" }]);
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

  it("skips thread reads in non-default modes and excludes archived remote hits while prioritizing live shell rows", () => {
    const readSpy = vi.fn();
    const proxiedThreads = new Proxy<Record<string, ReturnType<typeof makeThreadShell>>>(
      {
        "t-live": makeThreadShell("t-live", { title: "Live Renamed", updatedAt: T0 }),
      },
      {
        ownKeys(target) {
          readSpy();
          return Reflect.ownKeys(target);
        },
        get(target, prop, receiver) {
          readSpy();
          return Reflect.get(target, prop, receiver);
        },
      },
    );

    for (const mode of ["seats", "approvals", "context", "verbs", "waves", "files"] as const) {
      expect(
        buildThreadResults({
          mode,
          trimmedQuery: "live",
          threadsById: proxiedThreads,
          projectsById: {},
          activeRemoteData: null,
          t: sourceText,
        }),
      ).toEqual([]);
    }
    expect(readSpy).not.toHaveBeenCalled();

    const archivedThread = makeThreadShell("t-archived", { title: "Stale Archived" });
    const liveThread = makeThreadShell("t-live", { title: "Live Updated Title" });
    const staleRemoteCopy = makeThreadShell("t-live", { title: "Stale Remote Title" });
    const results = buildThreadResults({
      mode: "default",
      trimmedQuery: "title",
      threadsById: { "t-live": liveThread },
      archivedThreadsById: { "t-archived": archivedThread },
      projectsById: { "proj-1": makeProject({ id: "proj-1", title: "Hobotnica" }) },
      activeRemoteData: {
        matches: [
          { threadId: "t-archived", projectId: "proj-1", snippet: "archived hit", updatedAt: T0 },
          { threadId: "t-live", projectId: "proj-1", snippet: "live hit", updatedAt: T0 },
        ],
        threads: [archivedThread, staleRemoteCopy],
      } as never,
      t: sourceText,
    });
    expect(results.map((entry) => [entry.threadId, entry.title, entry.snippet])).toEqual([
      ["t-live", "Live Updated Title", "live hit"],
    ]);
  });
});

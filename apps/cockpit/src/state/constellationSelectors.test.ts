import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  T0,
  T0_MS,
  makeClaudeProvider,
  makeNavThread,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
} from "../testUtils/cockpitFixtures.ts";
import {
  cubicBezierPoint,
  diamondPoints,
  fiberCurvePath,
  fiberPacketOffsets,
  fiberStrokeWidth,
  isSeatOnProvider,
  openMissionDraft,
  resolveFiberPhase,
  selectConstellationClusters,
  selectConstellationFleetPulse,
  selectLiveTelemetrySeats,
  type ConstellationSourceState,
  type FiberCurve,
} from "./constellationSelectors.ts";
import { createInitialShellState } from "./shellReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import { createInitialActiveThreadState } from "./threadSync.ts";

const LATER = "2026-11-28T08:00:00.000Z";

function editing(path: string) {
  return [{ path, op: "edit" as const, at: T0_MS, source: "push" as const }];
}

function makePullRequest(number: number, state: "open" | "merged"): WireThreadPullRequestLink {
  return {
    number,
    host: "github.com",
    repository: "acme/alpha",
    url: `https://github.com/acme/alpha/pull/${number}`,
    snapshot: {
      updatedAt: T0,
      isDraft: false,
      title: "Alpha PR",
      state,
      headBranch: "feat/alpha",
      baseBranch: "main",
      syncedAt: T0,
    },
    stack: null,
    source: "created",
    linkedAt: T0,
  };
}

function buildSource(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  telemetry: ReadonlyArray<WireSubagentTelemetryEntry>,
  providers: ReadonlyArray<WireProviderStatus> = [],
): ConstellationSourceState {
  return {
    shell: {
      ...createInitialShellState(),
      projectsById: {
        "proj-a": makeProject({ id: "proj-a", title: "Alpha", workspaceRoot: "/repo/alpha" }),
        "proj-b": makeProject({ id: "proj-b", title: "Beta", workspaceRoot: "/repo/beta" }),
      },
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    threadSubagentsByThreadId: {},
    providers,
  };
}

const alphaRunning = makeNavThread("alpha-run", "proj-a", {
  title: "Ship the alpha mission",
  status: "running",
  activityRunStatus: "running",
  activeRunId: "run-a",
  providerInstanceId: "claudeAgent",
  branch: "feat/alpha",
  worktreePath: "/wt/alpha-run",
  pullRequests: [makePullRequest(41, "merged"), makePullRequest(42, "open")],
});
const alphaIdle = makeNavThread("alpha-idle", "proj-a", {
  title: "Alpha follow-up",
  updatedAt: LATER,
});
const betaNeedsYou = makeNavThread("beta-ask", "proj-b", {
  title: "Beta needs approval",
  pendingOperatorActionCount: 1,
  pendingOperatorActions: [
    { kind: "approval", id: "req-1", summary: "Approve deploy", createdAt: T0 },
  ],
});
const betaSettled = makeNavThread("beta-done", "proj-b", {
  title: "Beta shipped",
  settledAt: LATER,
  worktreePath: "/wt/beta-done",
});
const childShell = makeThreadShell("seat-child", {
  projectId: "proj-a",
  status: "running",
  lineage: {
    parentThreadId: "alpha-run",
    relationshipToParent: "subagent",
    rootThreadId: "alpha-run",
  },
});

const seatClaude = makeTelemetryEntry({
  key: "seat-claude",
  subagentId: "seat-claude",
  owningThreadId: "alpha-run",
  title: "Implementer",
  providerDriver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  cwd: "/wt/alpha-run",
  workingSet: editing("src/app.ts"),
  tokenUsage: { totalTokens: 1_200 },
});
const seatCodex = makeTelemetryEntry({
  key: "seat-codex",
  subagentId: "seat-codex",
  owningThreadId: "alpha-run",
  title: "Refactorer",
  cwd: "/wt/seat-codex",
  workingSet: [...editing("./src/app.ts"), ...editing("src/other.ts")],
  tokenUsage: { inputTokens: 500, outputTokens: 300 },
});
const seatDone = makeTelemetryEntry({
  key: "seat-done",
  subagentId: "seat-done",
  owningThreadId: "alpha-run",
  title: "Finished reviewer",
  phase: "completed",
  completedAtMs: T0_MS + 60_000,
  workingSet: editing("src/other.ts"),
  tokenUsage: { totalTokens: 9_999 },
});
const betaSeat = makeTelemetryEntry({
  key: "seat-beta",
  subagentId: "seat-beta",
  owningThreadId: "beta-ask",
  title: "Beta scout",
  cwd: "/wt/alpha-run",
  workingSet: editing("src/app.ts"),
  tokenUsage: { totalTokens: 100 },
});

const ALL_THREADS = [alphaRunning, alphaIdle, betaNeedsYou, betaSettled, childShell];
const ALL_SEATS = [seatClaude, seatCodex, seatDone, betaSeat];

describe("selectConstellationClusters", () => {
  it("groups live root threads into per-project clusters with a featured mission", () => {
    const clusters = selectConstellationClusters(buildSource(ALL_THREADS, ALL_SEATS));

    expect(clusters.map((cluster) => cluster.projectId)).toEqual(["proj-a", "proj-b"]);
    const [alpha, beta] = clusters;
    expect(alpha!.title).toBe("Alpha");
    expect(alpha!.threads.map((node) => node.thread.id)).toEqual(["alpha-run", "alpha-idle"]);
    expect(alpha!.featured.thread.id).toBe("alpha-run");
    expect(alpha!.featured.tone).toBe("running");
    expect(alpha!.worktreeBranch).toBe("feat/alpha");
    expect(alpha!.worktreePath).toBe("/wt/alpha-run");
    expect(alpha!.pullRequest).toMatchObject({ number: 42, state: "open", count: 2 });

    expect(beta!.threads.map((node) => node.thread.id)).toEqual(["beta-ask"]);
    expect(beta!.featured.tone).toBe("needs_you");
    expect(beta!.needsYouCount).toBe(1);
    expect(beta!.pullRequest).toBeNull();
  });

  it("lists only active child agents with tokens and resolved worktrees", () => {
    const [alpha] = selectConstellationClusters(buildSource(ALL_THREADS, ALL_SEATS));

    expect(alpha!.agents.map((node) => node.agent.key)).toEqual(["seat-claude", "seat-codex"]);
    expect(alpha!.agents.map((node) => node.owningThreadId)).toEqual(["alpha-run", "alpha-run"]);
    expect(alpha!.agents.map((node) => node.totalTokens)).toEqual([1_200, 800]);
    expect(alpha!.agents.map((node) => node.cwd)).toEqual(["/wt/alpha-run", "/wt/seat-codex"]);
    expect(alpha!.tokenTotal).toBe(2_000);
  });

  it("reports exact colliding seat keys and paths among active seats of one mission", () => {
    const [alpha, beta] = selectConstellationClusters(buildSource(ALL_THREADS, ALL_SEATS));

    expect(alpha!.collisions).toEqual([
      {
        threadId: "alpha-run",
        path: "src/app.ts",
        seatKeys: ["seat-claude", "seat-codex"],
        seatTitles: ["Implementer", "Refactorer"],
        taskIds: ["alpha-run/seat-claude", "alpha-run/seat-codex"],
        workingDirectories: ["/wt/alpha-run", "/wt/seat-codex"],
        directoryRelation: "different",
      },
    ]);
    expect(alpha!.agents.every((node) => node.colliding)).toBe(true);
    // A settled seat editing the same path and a seat in another mission never collide.
    expect(beta!.collisions).toEqual([]);
  });

  it("drops collisions once a colliding seat settles", () => {
    const settledCodex = { ...seatCodex, phase: "completed" as const, completedAtMs: T0_MS };
    const [alpha] = selectConstellationClusters(
      buildSource(ALL_THREADS, [seatClaude, settledCodex, seatDone]),
    );

    expect(alpha!.collisions).toEqual([]);
    expect(alpha!.agents.map((node) => node.agent.key)).toEqual(["seat-claude"]);
  });

  it("filters by project and settled scope", () => {
    const source = buildSource(ALL_THREADS, ALL_SEATS);

    expect(
      selectConstellationClusters(source, { projectId: "proj-b" }).map((c) => c.projectId),
    ).toEqual(["proj-b"]);
    expect(
      selectConstellationClusters(source, { projectId: "proj-b" })[0]!.threads.map(
        (node) => node.thread.id,
      ),
    ).toEqual(["beta-ask"]);

    const withSettled = selectConstellationClusters(source, {
      projectId: "proj-b",
      includeSettled: true,
    });
    expect(withSettled[0]!.threads.map((node) => node.thread.id)).toEqual([
      "beta-ask",
      "beta-done",
    ]);
    expect(withSettled[0]!.threads[1]!.settled).toBe(true);

    const settledOnly = selectConstellationClusters(source, { settledOnly: true });
    expect(settledOnly.map((cluster) => cluster.projectId)).toEqual(["proj-b"]);
    expect(settledOnly[0]!.featured.thread.id).toBe("beta-done");
  });

  it("counts a subagent's pending approval toward its parent cluster", () => {
    const askingChild = makeThreadShell("seat-asking", {
      projectId: "proj-a",
      status: "running",
      lineage: {
        parentThreadId: "alpha-run",
        relationshipToParent: "subagent",
        rootThreadId: "alpha-run",
      },
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [
        { kind: "approval", id: "child-req", summary: "Approve migration", createdAt: T0 },
      ],
    });
    const source = buildSource([...ALL_THREADS, askingChild], ALL_SEATS);
    const [alpha] = selectConstellationClusters(source);

    expect(alpha!.projectId).toBe("proj-a");
    expect(alpha!.featured.thread.id).toBe("alpha-run");
    expect(alpha!.featured.tone).toBe("needs_you");
    expect(alpha!.featured.status).toMatchObject({ kind: "approval", attentionCount: 1 });
    expect(alpha!.needsYouCount).toBe(1);
    expect(selectConstellationFleetPulse(source).needsYouRootThreadCount).toBe(2);

    const [baseline] = selectConstellationClusters(buildSource(ALL_THREADS, ALL_SEATS));
    expect(baseline!.needsYouCount).toBe(0);
  });

  it("returns no clusters when every root thread is settled or archived", () => {
    const archived = { ...alphaRunning, archivedAt: LATER };
    expect(selectConstellationClusters(buildSource([archived, betaSettled], []))).toEqual([]);
  });
});

describe("selectConstellationFleetPulse", () => {
  const claude = makeClaudeProvider({
    usageLimits: {
      checkedAt: T0,
      windows: [
        { kind: "session", id: "5h", label: "5 hour", usedPercent: 40 },
        { kind: "weekly", id: "7d", label: "Weekly", usedPercent: 92 },
      ],
    },
  });
  const codex = makeProvider({ status: "error" });
  const disabled = makeProvider({ instanceId: "codex-2", enabled: false });

  it("totals active seats, missions, worktrees, and tokens", () => {
    const pulse = selectConstellationFleetPulse(
      buildSource(ALL_THREADS, ALL_SEATS, [claude, codex, disabled]),
    );

    expect(pulse.activeSeatCount).toBe(3);
    expect(pulse.activeRootThreadCount).toBe(3);
    expect(pulse.runningRootThreadCount).toBe(1);
    expect(pulse.needsYouRootThreadCount).toBe(1);
    // alpha-run's worktree is shared by two seats; seat-codex runs in its own.
    expect(pulse.activeWorktreeCount).toBe(2);
    expect(pulse.activeTokenTotal).toBe(2_100);
  });

  it("scopes pulse totals to one project", () => {
    const pulse = selectConstellationFleetPulse(buildSource(ALL_THREADS, ALL_SEATS), {
      projectId: "proj-b",
    });

    expect(pulse.activeSeatCount).toBe(1);
    expect(pulse.activeRootThreadCount).toBe(1);
    expect(pulse.activeTokenTotal).toBe(100);
  });

  it("reports provider pool health from quota windows and provider status", () => {
    const pools = selectConstellationFleetPulse(
      buildSource(ALL_THREADS, ALL_SEATS, [claude, codex, disabled]),
    ).providerPools;

    expect(pools.map((pool) => pool.instanceId)).toEqual(["claudeAgent", "codex"]);
    expect(pools[0]).toMatchObject({
      label: "Claude",
      identityKey: "claude",
      colorVar: "var(--provider-claude)",
      status: "ready",
      health: "strained",
      remainingPercent: 8,
      // seat-claude only; alpha-run's own active run is reported apart from child seats.
      activeSeatCount: 1,
      rootRunCount: 1,
    });
    expect(pools[1]).toMatchObject({
      identityKey: "codex",
      health: "down",
      remainingPercent: null,
      activeSeatCount: 2,
      rootRunCount: 0,
    });
  });

  it("marks a ready provider with room as healthy", () => {
    const pulse = selectConstellationFleetPulse({
      shell: createInitialShellState(),
      subagentTelemetryByKey: {},
      threadSubagentsByThreadId: {},
      activeThread: createInitialActiveThreadState(),
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ kind: "session", id: "5h", label: "5 hour", usedPercent: 10 }],
          },
        }),
      ],
    });
    const [pool] = pulse.providerPools;

    expect(pool).toMatchObject({ health: "healthy", remainingPercent: 90, activeSeatCount: 0 });
  });
});

describe("fiber telemetry vocabulary", () => {
  const curve: FiberCurve = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 10 },
    { x: 30, y: 10 },
  ];

  it("ranks faults over gates over tools over thinking", () => {
    const agent = (overrides: Partial<Parameters<typeof resolveFiberPhase>[0]> = {}) => ({
      phase: "thinking" as const,
      operatorPendingActionCount: 0,
      isFailed: false,
      ...overrides,
    });
    expect(resolveFiberPhase(agent())).toBe("thinking");
    expect(resolveFiberPhase(agent({ phase: "tool_running" }))).toBe("tool");
    expect(resolveFiberPhase(agent({ phase: "tool_running", operatorPendingActionCount: 1 }))).toBe(
      "gate",
    );
    expect(resolveFiberPhase(agent({ phase: "awaiting_approval" }))).toBe("gate");
    expect(resolveFiberPhase(agent({ phase: "awaiting_approval", isFailed: true }))).toBe("failed");
    expect(resolveFiberPhase(agent({ phase: "completed" }))).toBe("idle");
  });

  it("scales stroke width linearly by tokens between 1.3 and 3.2px", () => {
    expect(fiberStrokeWidth(null, 1_000)).toBe(1.3);
    expect(fiberStrokeWidth(0, 1_000)).toBe(1.3);
    expect(fiberStrokeWidth(500, 0)).toBe(1.3);
    expect(fiberStrokeWidth(1_000, 1_000)).toBe(3.2);
    expect(fiberStrokeWidth(5_000, 1_000)).toBe(3.2);
    expect(fiberStrokeWidth(500, 1_000)).toBe(2.25);
  });

  it("phases three packets by (toolCount % 5) / 5 and keeps them off the anchors", () => {
    expect(fiberPacketOffsets(0)).toEqual([0.14, 0.38, 0.62]);
    expect(fiberPacketOffsets(5)).toEqual(fiberPacketOffsets(0));
    expect(fiberPacketOffsets(7)).toEqual([0.428, 0.668, 0.188]);
    expect(fiberPacketOffsets(Number.NaN)).toEqual(fiberPacketOffsets(0));
    for (const count of [0, 1, 2, 3, 4]) {
      for (const offset of fiberPacketOffsets(count)) {
        expect(offset).toBeGreaterThanOrEqual(0.14);
        expect(offset).toBeLessThanOrEqual(0.86);
      }
    }
  });

  it("evaluates and serialises cubic Bezier fibers deterministically", () => {
    expect(cubicBezierPoint(0, curve)).toEqual({ x: 0, y: 0 });
    expect(cubicBezierPoint(1, curve)).toEqual({ x: 30, y: 10 });
    expect(cubicBezierPoint(0.5, curve)).toEqual({ x: 15, y: 5 });
    expect(fiberCurvePath(curve)).toBe("M 0 0 C 10 0, 20 10, 30 10");
    expect(diamondPoints({ x: 10, y: 10 }, 2)).toBe("10,8 12,10 10,12 8,10");
  });
});

describe("mission drafts", () => {
  function draftAfter(initial: string, input: Parameters<typeof openMissionDraft>[1]): string {
    let text = initial;
    openMissionDraft(
      {
        setSelectedProjectFilterId: vi.fn(),
        selectThread: vi.fn(),
        updateThreadDraft: (
          _key: string,
          update: (current: { text: string }) => { text: string },
        ) => {
          text = update({ text }).text;
        },
      } as never,
      input,
    );
    return text;
  }

  it("tags the draft with the roster keyword once and appends directives", () => {
    expect(draftAfter("", { rosterKeyword: "review" })).toBe("review: ");
    expect(draftAfter("Check auth", { rosterKeyword: "review" })).toBe("review: Check auth");
    expect(draftAfter("Review: already tagged", { rosterKeyword: "review" })).toBe(
      "Review: already tagged",
    );
    expect(
      draftAfter("Earlier notes", { directive: "  Audit the diff  ", rosterKeyword: null }),
    ).toBe("Earlier notes\n\nAudit the diff");
    expect(draftAfter("", { directive: "Audit", rosterKeyword: "c++" })).toBe("c++: Audit");
  });

  it("pins the project filter, fills the new-thread draft and opens the composer", () => {
    let draft = { text: "Earlier notes" };
    const state = {
      setSelectedProjectFilterId: vi.fn(),
      selectThread: vi.fn(),
      updateThreadDraft: vi.fn((key: string, update: (current: typeof draft) => typeof draft) => {
        expect(key).toBe(NEW_THREAD_DRAFT_KEY);
        draft = update(draft);
      }),
    };
    openMissionDraft(state as never, {
      projectId: "proj-a",
      rosterKeyword: "council",
      directive: "Review the auth change",
    });
    expect(state.setSelectedProjectFilterId).toHaveBeenCalledWith("proj-a");
    expect(draft.text).toBe("council: Earlier notes\n\nReview the auth change");
    expect(state.selectThread).toHaveBeenCalledWith(null);

    openMissionDraft(state as never, { projectId: null, rosterKeyword: "council" });
    expect(state.setSelectedProjectFilterId).toHaveBeenCalledTimes(1);
  });
});

describe("live provider seats", () => {
  it("keeps running child seats only, oldest first, and matches them to providers", () => {
    const seats = selectLiveTelemetrySeats({
      late: makeTelemetryEntry({
        key: "late",
        subagentId: "late",
        owningThreadId: "t",
        startedAtMs: T0_MS + 10,
        providerInstanceId: "claudeAgent",
        providerDriver: "claudeAgent",
      }),
      early: makeTelemetryEntry({
        key: "early",
        subagentId: "early",
        owningThreadId: "t",
        startedAtMs: T0_MS,
        providerInstanceId: null,
        providerDriver: "codex",
      }),
      done: makeTelemetryEntry({
        key: "done",
        subagentId: "done",
        owningThreadId: "t",
        phase: "completed",
        completedAtMs: T0_MS + 50,
      }),
      paused: makeTelemetryEntry({
        key: "paused",
        subagentId: "paused",
        owningThreadId: "t",
        workState: "paused",
      }),
      root: makeTelemetryEntry({
        key: "root",
        subagentId: "root",
        owningThreadId: "t",
        origin: "root",
      }),
    });
    expect(seats.map((seat) => seat.key)).toEqual(["early", "late"]);
    const codex = { instanceId: "codex-work", driver: "codex" };
    const claude = { instanceId: "claudeAgent", driver: "claudeAgent" };
    expect(isSeatOnProvider(seats[0]!, codex)).toBe(true);
    expect(isSeatOnProvider(seats[0]!, claude)).toBe(false);
    expect(isSeatOnProvider(seats[1]!, claude)).toBe(true);
    expect(isSeatOnProvider(seats[1]!, { instanceId: "claude-2", driver: "claudeAgent" })).toBe(
      false,
    );
  });
});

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
  makeNavThread,
  makeProject,
  makeTelemetryEntry,
  makeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";
import {
  cubicBezierPoint,
  diamondPoints,
  fiberCurvePath,
  fiberPacketOffsets,
  fiberStrokeWidth,
  formatConstellationTokens,
  openMissionDraft,
  resolveFiberPhase,
  selectConstellationSystems,
  selectVisibleUnownedTasks,
  type ConstellationSourceState,
  type FiberCurve,
} from "./constellationSelectors.ts";
import { selectConstellationTopbarSummary } from "./constellationTopbarSummary.ts";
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

describe("selectConstellationSystems", () => {
  it("groups watches by peer in both directions, including settled roots outside the map scope", () => {
    const activeThreadWatches = [
      { watchId: "1", targetThreadId: betaNeedsYou.id, wakeGroup: "docs" },
      { watchId: "2", targetThreadId: betaNeedsYou.id, wakeGroup: "docs" },
      { watchId: "3", targetThreadId: betaSettled.id },
    ];
    const systems = selectConstellationSystems(
      buildSource(
        [
          { ...alphaRunning, activeThreadWatches },
          betaNeedsYou,
          {
            ...betaSettled,
            activeThreadWatches: [{ watchId: "4", targetThreadId: betaNeedsYou.id }],
          },
        ],
        [],
      ),
    );
    expect(systems).toHaveLength(2);
    expect(systems[0]).toMatchObject({
      activeWatches: activeThreadWatches,
      watchTargets: [
        {
          threadId: betaNeedsYou.id,
          title: betaNeedsYou.title,
          watchCount: 2,
          wakeGroups: ["docs"],
        },
        { threadId: betaSettled.id, title: betaSettled.title, watchCount: 1, wakeGroups: [] },
      ],
    });
    expect(systems[1]).toMatchObject({
      activeWatches: [],
      watchedByThreadIds: [alphaRunning.id, betaSettled.id],
      watchedBy: [
        { threadId: alphaRunning.id, title: alphaRunning.title, wakeGroups: ["docs"] },
        { threadId: betaSettled.id, wakeGroups: [] },
      ],
    });
  });

  it("excludes archived projects from watch counts and rosters while keeping settled peers", () => {
    const peer = { ...alphaIdle, settledAt: LATER, launchedByThreadId: alphaRunning.id };
    const retained = { watchId: "1", targetThreadId: peer.id };
    const source = buildSource(
      [
        {
          ...alphaRunning,
          launchedByThreadId: betaNeedsYou.id,
          activeThreadWatches: [retained, { watchId: "2", targetThreadId: betaSettled.id }],
        },
        peer,
        {
          ...betaNeedsYou,
          activeThreadWatches: [{ watchId: "3", targetThreadId: alphaRunning.id }],
        },
        { ...betaSettled, launchedByThreadId: alphaRunning.id },
      ],
      [],
    );
    const systems = selectConstellationSystems({
      ...source,
      shell: {
        ...source.shell,
        projectsById: {
          ...source.shell.projectsById,
          "proj-b": makeProject({ id: "proj-b", archivedAt: LATER }),
        },
      },
    });
    expect(systems).toMatchObject([
      {
        activeWatches: [retained],
        watchTargets: [{ threadId: peer.id }],
        watchedBy: [],
        launchedThreadIds: [peer.id],
        launchedByThreadId: null,
        launcher: null,
      },
    ]);
  });

  it("keeps loaded launch children across scopes, excluding delegates and archived threads", () => {
    const launcher = { ...alphaRunning, chiefOfStaffScope: "global" as const };
    const origin = { launchedByThreadId: launcher.id };
    const systems = selectConstellationSystems(
      buildSource(
        [
          launcher,
          { ...betaSettled, ...origin },
          { ...betaNeedsYou, ...origin, chiefOfStaffScope: "project" },
          { ...childShell, ...origin },
          { ...alphaIdle, ...origin, archivedAt: LATER },
        ],
        [],
      ),
    );
    expect(systems).toHaveLength(2);
    expect(systems[0]).toMatchObject({
      chiefOfStaffScope: "global",
      launchedByThreadId: null,
      launchedThreadIds: [betaNeedsYou.id, betaSettled.id],
      launchedThreads: [{ tone: "needs_you" }, { settled: true }],
    });
    expect(systems[1]).toMatchObject({
      chiefOfStaffScope: "project",
      ...origin,
      launcher,
      launchedThreadIds: [],
    });
  });

  it("flattens orchestrator threads across projects with repo metadata, seats, PRs, and collisions", () => {
    const systems = selectConstellationSystems(buildSource(ALL_THREADS, ALL_SEATS));

    expect(systems.map((system) => system.thread.thread.id)).toEqual([
      "alpha-run",
      "beta-ask",
      "alpha-idle",
    ]);
    const [alphaRun, betaAsk, alphaIdle] = systems;
    expect(alphaRun).toMatchObject({
      projectId: "proj-a",
      projectTitle: "Alpha",
      tokenTotal: 2_000,
      needsYouCount: 0,
      worktreeBranch: "feat/alpha",
      worktreePath: "/wt/alpha-run",
      pullRequest: { number: 42, state: "open", count: 2 },
    });
    expect(alphaRun!.agents.map((node) => node.agent.key)).toEqual(["seat-claude", "seat-codex"]);
    expect(alphaRun!.agents.map((node) => node.totalTokens)).toEqual([1_200, 800]);
    expect(alphaRun!.agents.map((node) => node.cwd)).toEqual(["/wt/alpha-run", "/wt/seat-codex"]);
    expect(alphaRun!.collisions).toEqual([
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
    expect(alphaRun!.agents.every((node) => node.colliding)).toBe(true);
    expect(betaAsk!.projectTitle).toBe("Beta");
    expect(betaAsk!.agents.map((node) => node.agent.subagentId)).toEqual(["seat-beta"]);
    expect(betaAsk!.needsYouCount).toBe(1);
    expect(betaAsk!.collisions).toEqual([]);
    expect(betaAsk!.pullRequest).toBeNull();
    expect(alphaIdle!.projectTitle).toBe("Alpha");
    expect(alphaIdle!.agents).toEqual([]);
  });

  it("drops collisions once a colliding seat settles", () => {
    const settledCodex = { ...seatCodex, phase: "completed" as const, completedAtMs: T0_MS };
    const [alpha] = selectConstellationSystems(
      buildSource(ALL_THREADS, [seatClaude, settledCodex, seatDone]),
    );
    expect(alpha!.collisions).toEqual([]);
    expect(alpha!.agents.map((node) => node.agent.key)).toEqual(["seat-claude"]);
  });

  it("counts a subagent pending approval toward its parent orchestrator system", () => {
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
    const [alpha] = selectConstellationSystems(
      buildSource([...ALL_THREADS, askingChild], ALL_SEATS),
    );
    expect(alpha!.thread.thread.id).toBe("alpha-run");
    expect(alpha!.thread.tone).toBe("needs_you");
    expect(alpha!.thread.status).toMatchObject({ kind: "approval", attentionCount: 1 });
    expect(alpha!.needsYouCount).toBe(1);
  });

  it("supports includeSettled and settledOnly scopes and skips archived projects or settled-only fleets", () => {
    const source = buildSource(ALL_THREADS, ALL_SEATS);
    expect(
      selectConstellationSystems(source, { includeSettled: true }).map((s) => s.thread.thread.id),
    ).toEqual(["alpha-run", "beta-ask", "alpha-idle", "beta-done"]);
    expect(
      selectConstellationSystems(source, { settledOnly: true }).map((s) => s.thread.thread.id),
    ).toEqual(["beta-done"]);

    const archived = { ...alphaRunning, archivedAt: LATER };
    expect(selectConstellationSystems(buildSource([archived, betaSettled], []))).toEqual([]);

    const withArchivedProject: ConstellationSourceState = {
      ...source,
      shell: {
        ...source.shell,
        projectsById: {
          ...source.shell.projectsById,
          "proj-b": makeProject({ id: "proj-b", title: "Beta", archivedAt: LATER }),
        },
      },
    };
    expect(selectConstellationSystems(withArchivedProject).map((s) => s.projectId)).toEqual([
      "proj-a",
      "proj-a",
    ]);
  });

  it("keeps failed seats from the current or latest wave visible without inflating live tokens or collisions", () => {
    const workingA = { ...seatClaude, waveId: "wave-1" };
    const failedB = {
      ...seatCodex,
      waveId: "wave-1",
      phase: "failed" as const,
      completedAtMs: T0_MS + 10_000,
    };
    const [alpha] = selectConstellationSystems(buildSource(ALL_THREADS, [workingA, failedB]));
    expect(alpha!.agents.map((node) => node.agent.key)).toEqual(["seat-claude", "seat-codex"]);
    expect(alpha!.agents.find((node) => node.agent.key === "seat-codex")?.agent.isFailed).toBe(
      true,
    );
    // Token totals and edit collisions remain strictly live-scoped.
    expect(alpha!.tokenTotal).toBe(1_200);
    expect(alpha!.collisions).toEqual([]);

    // Once a newer wave is active, failed seats from an older wave drop out of the live display set.
    const nextWaveSeat = makeTelemetryEntry({
      key: "seat-wave-2",
      subagentId: "seat-wave-2",
      owningThreadId: "alpha-run",
      waveId: "wave-2",
      title: "Fresh worker",
      phase: "tool_running",
      startedAtMs: T0_MS + 20_000,
    });
    const [alphaNext] = selectConstellationSystems(
      buildSource(ALL_THREADS, [failedB, nextWaveSeat]),
    );
    expect(alphaNext!.agents.map((node) => node.agent.key)).toEqual(["seat-wave-2"]);
  });

  it("filters unowned tasks by archived project and summarizes topbar orchestrators and active agents", () => {
    const orphanActive = makeTelemetryEntry({
      key: "orphan-active",
      subagentId: "orphan-active",
      owningThreadId: "missing-root",
      phase: "tool_running",
    });
    const orphanPaused = makeTelemetryEntry({
      key: "orphan-paused",
      subagentId: "orphan-paused",
      owningThreadId: "missing-root",
      phase: "thinking",
      workState: "paused",
      pause: {
        reason: "turn_limit",
        sourceRunId: "run-orphan-paused",
        requiredNativeSessionId: null,
        canContinueInSession: true,
        partialSummary: null,
        remainingContinuations: 1,
      },
    });
    const orphanArchivedChild = makeThreadShell("archived-orphan-child", {
      projectId: "proj-b",
      status: "running",
    });
    const orphanArchived = makeTelemetryEntry({
      key: "orphan-archived",
      subagentId: "orphan-archived",
      owningThreadId: "missing-archived-root",
      childThreadId: "archived-orphan-child",
      phase: "tool_running",
    });
    const pausedSeat = makeTelemetryEntry({
      key: "seat-paused",
      subagentId: "seat-paused",
      owningThreadId: "alpha-run",
      phase: "thinking",
      workState: "paused",
      pause: {
        reason: "turn_limit",
        sourceRunId: "run-seat-paused",
        requiredNativeSessionId: null,
        canContinueInSession: true,
        partialSummary: null,
        remainingContinuations: 1,
      },
    });
    const base = buildSource(
      [...ALL_THREADS, orphanArchivedChild],
      [seatClaude, pausedSeat, orphanActive, orphanPaused, orphanArchived],
    );
    const archivedBeta: ConstellationSourceState = {
      ...base,
      shell: {
        ...base.shell,
        projectsById: {
          ...base.shell.projectsById,
          "proj-b": makeProject({ id: "proj-b", title: "Beta", archivedAt: LATER }),
        },
      },
    };

    const visibleUnowned = selectVisibleUnownedTasks(archivedBeta);
    expect(visibleUnowned.map((task) => task.agent.key)).toEqual([
      "orphan-active",
      "orphan-paused",
    ]);

    // 2 unarchived unsettled roots (alpha-run, alpha-idle); active agents = seatClaude + orphanActive (paused & archived excluded).
    expect(selectConstellationTopbarSummary(archivedBeta)).toBe("2:2");
  });

  it("matches constellation systems and unowned counts across nested delegates, duplicates, and settled roots", () => {
    const nestedChild = makeThreadShell("alpha-child", {
      projectId: "proj-a",
      lineage: {
        parentThreadId: "alpha-run",
        rootThreadId: "alpha-run",
        relationshipToParent: "subagent",
      },
    });
    const settledChild = makeThreadShell("settled-child", {
      projectId: "proj-b",
      lineage: {
        parentThreadId: "beta-done",
        rootThreadId: "beta-done",
        relationshipToParent: "subagent",
      },
    });
    const directSeat = makeTelemetryEntry({
      key: "seat-shared",
      subagentId: "seat-shared",
      owningThreadId: "alpha-run",
      phase: "tool_running",
    });
    const nestedDuplicate = makeTelemetryEntry({
      key: "seat-shared-nested",
      subagentId: "seat-shared",
      owningThreadId: "alpha-child",
      parentThreadId: "alpha-child",
      phase: "tool_running",
    });
    const nestedUnique = makeTelemetryEntry({
      key: "seat-nested",
      subagentId: "seat-nested",
      owningThreadId: "alpha-child",
      parentThreadId: "alpha-child",
      phase: "thinking",
    });
    const settledRootNested = makeTelemetryEntry({
      key: "seat-on-settled",
      subagentId: "seat-on-settled",
      owningThreadId: "settled-child",
      parentThreadId: "settled-child",
      phase: "tool_running",
    });
    const source = buildSource(
      [...ALL_THREADS, nestedChild, settledChild],
      [directSeat, nestedDuplicate, nestedUnique, settledRootNested],
    );

    const systems = selectConstellationSystems(source);
    const unowned = selectVisibleUnownedTasks(source);
    const expectedActive =
      systems.reduce(
        (sum, system) => sum + system.agents.filter((entry) => entry.agent.isActive).length,
        0,
      ) + unowned.filter((task) => task.agent.isActive).length;

    expect(selectConstellationTopbarSummary(source)).toBe(`${systems.length}:${expectedActive}`);
    expect(selectConstellationTopbarSummary(source)).toBe("3:2");
  });

  const summaryParityCases: ReadonlyArray<{
    readonly name: string;
    readonly build: () => ConstellationSourceState;
    readonly expected: string;
  }> = [
    {
      name: "empty shell",
      build: () => buildSource([], []),
      expected: "0:0",
    },
    {
      name: "mixed active, completed, failed, and settled roots",
      build: () =>
        buildSource(ALL_THREADS, [
          seatClaude,
          seatCodex,
          seatDone,
          betaSeat,
          { ...seatDone, key: "seat-failed", subagentId: "seat-failed", phase: "failed" },
        ]),
      expected: "3:3",
    },
    {
      name: "archived root and archived project excluded",
      build: () => {
        const base = buildSource(
          [{ ...alphaRunning, archivedAt: LATER }, alphaIdle, betaNeedsYou, betaSettled],
          [seatClaude, betaSeat],
        );
        return {
          ...base,
          shell: {
            ...base.shell,
            projectsById: {
              ...base.shell.projectsById,
              "proj-b": makeProject({ id: "proj-b", title: "Beta", archivedAt: LATER }),
            },
          },
        };
      },
      expected: "1:0",
    },
    {
      name: "nested delegates, deduplicated subagentIds, and unowned active/paused tasks",
      build: () => {
        const nestedChild = makeThreadShell("alpha-child", {
          projectId: "proj-a",
          lineage: {
            parentThreadId: "alpha-run",
            rootThreadId: "alpha-run",
            relationshipToParent: "subagent",
          },
        });
        const archivedChild = makeThreadShell("archived-child", {
          projectId: "proj-b",
          status: "running",
        });
        const base = buildSource(
          [...ALL_THREADS, nestedChild, archivedChild],
          [
            makeTelemetryEntry({
              key: "direct",
              subagentId: "shared-id",
              owningThreadId: "alpha-run",
              phase: "tool_running",
            }),
            makeTelemetryEntry({
              key: "nested-dup",
              subagentId: "shared-id",
              owningThreadId: "alpha-child",
              parentThreadId: "alpha-child",
              phase: "tool_running",
            }),
            makeTelemetryEntry({
              key: "nested-active",
              subagentId: "nested-active",
              owningThreadId: "alpha-child",
              parentThreadId: "alpha-child",
              phase: "thinking",
            }),
            makeTelemetryEntry({
              key: "unowned-active",
              subagentId: "unowned-active",
              owningThreadId: "missing-owner",
              phase: "tool_running",
            }),
            makeTelemetryEntry({
              key: "unowned-paused",
              subagentId: "unowned-paused",
              owningThreadId: "missing-owner",
              phase: "thinking",
              workState: "paused",
              pause: {
                reason: "turn_limit",
                sourceRunId: "run-unowned-paused",
                requiredNativeSessionId: null,
                canContinueInSession: true,
                partialSummary: null,
                remainingContinuations: 1,
              },
            }),
            makeTelemetryEntry({
              key: "unowned-archived",
              subagentId: "unowned-archived",
              owningThreadId: "missing-archived",
              childThreadId: "archived-child",
              phase: "tool_running",
            }),
          ],
        );
        return {
          ...base,
          shell: {
            ...base.shell,
            projectsById: {
              ...base.shell.projectsById,
              "proj-b": makeProject({ id: "proj-b", title: "Beta", archivedAt: LATER }),
            },
          },
        };
      },
      expected: "2:3",
    },
    {
      name: "rootThreadsById projection contributes active agents on mounted roots",
      build: () => {
        const base = buildSource([alphaRunning], []);
        return {
          ...base,
          rootThreadsById: {
            "alpha-run": {
              ...createInitialActiveThreadState(),
              threadId: "alpha-run",
              projection: {
                thread: alphaRunning,
                messages: [],
                runs: [],
                nodes: [],
                turnItems: [],
                visibleTurnItems: [],
                subagents: [
                  {
                    id: "proj-seat",
                    threadId: "alpha-run",
                    origin: "app_owned",
                    childThreadId: null,
                    providerInstanceId: "claudeAgent",
                    model: "claude-opus-5-5",
                    status: "running",
                    title: "Projected worker",
                    role: "general",
                    createdAt: T0,
                    updatedAt: T0,
                  },
                ],
                approvals: [],
                userInputRequests: [],
                secretRequests: [],
                pendingQueuedMessages: [],
                pullRequests: [],
                issues: [],
                checkpoints: [],
              } as never,
            },
          },
        };
      },
      expected: "1:1",
    },
  ];

  it.each(summaryParityCases)(
    "matches selectConstellationSystems + selectVisibleUnownedTasks for $name",
    ({ build, expected }) => {
      const source = build();
      const systems = selectConstellationSystems(source);
      const unowned = selectVisibleUnownedTasks(source);
      const expectedActive =
        systems.reduce(
          (sum, system) => sum + system.agents.filter((entry) => entry.agent.isActive).length,
          0,
        ) + unowned.filter((task) => task.agent.isActive).length;

      const summary = selectConstellationTopbarSummary(source);
      expect(summary).toBe(`${systems.length}:${expectedActive}`);
      expect(summary).toBe(expected);
    },
  );

  it("memoizes selectConstellationTopbarSummary across the 5 source references", () => {
    const source = buildSource(ALL_THREADS, [seatClaude]);
    expect(selectConstellationTopbarSummary(source)).toBe("3:1");

    // Mutating shell in place without changing any of the 5 references hits the memoized cache.
    const originalThreads = source.shell.threadsById;
    (source.shell as { threadsById: typeof originalThreads }).threadsById = {};
    const withNewProviders: ConstellationSourceState = { ...source, providers: [] };
    expect(selectConstellationTopbarSummary(withNewProviders)).toBe("3:1");

    // Replacing any of the 5 references invalidates the memoized summary.
    expect(
      selectConstellationTopbarSummary({
        ...source,
        shell: { ...source.shell, threadsById: {} },
      }),
    ).toBe("0:1");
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

describe("formatConstellationTokens", () => {
  it("returns unknown marker '--' when token telemetry is missing and formats reported counts", () => {
    expect(formatConstellationTokens(null)).toBe("--");
    expect(formatConstellationTokens(undefined)).toBe("--");
    expect(formatConstellationTokens(Number.NaN)).toBe("--");
    expect(formatConstellationTokens(-5)).toBe("--");
    expect(formatConstellationTokens(0)).toBe("0");
    expect(formatConstellationTokens(850)).toBe("850");
    expect(formatConstellationTokens(1_200)).toBe("1.2k");
    expect(formatConstellationTokens(2_400_000)).toBe("2.4M");
  });
});

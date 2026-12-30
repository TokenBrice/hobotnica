import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import {
  buildCouncilCompareDigest,
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  parseCouncilVerdict,
} from "./councilCompareHelpers.ts";
import {
  buildDelegationWaveLookups,
  extractDelegatedTaskIds,
  isCapabilitiesLookupToolItem,
  isDelegationLaunchToolItem,
  matchDelegationToolToWave,
} from "./fleetDelegationFolding.ts";
import {
  countAgentOperatorPendingActions,
  countFleetAttentionAgents,
  doesFleetAgentNeedAttention,
  groupFleetAgentsByWave,
  hasPausedDelegatedTask,
  isShellRuntimeRequestOperatorTargeted,
  selectFleetAgentsForThread,
  selectPausedTaskParentThreadIds,
  selectThreadFleet,
  resolveCompareCandidateKeys,
  type FleetAgentEntry,
} from "./fleetReducer.ts";
import { deriveWaveDisplayLabel } from "./fleetWaveLabel.ts";
import { isRuntimeRequestOperatorTargeted } from "./shellReducer.ts";
import { applyThreadStreamItem, createInitialActiveThreadState } from "./threadSync.ts";
import {
  detectWorkingSetCollisions,
  formatCompactModelEffort,
  resolveFirstOperatorPendingRequestId,
} from "./subagentDetails.ts";
import { describeAgentStatus, formatPausedReason, summarizeFleet } from "./subagentFormat.ts";
import {
  CODEX_SOL_THREAD,
  makeLocalTurnItems,
  makeProjection,
  makeSubagentRecord,
  makeThreadShell,
} from "../testUtils/cockpitDataFixtures.ts";
import { mergeSubagentSummaryPages } from "./store/storeHelpers.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);

describe("T6 delegated task lifecycle reconciliation", () => {
  const threadId = "parent";
  const childThreadId = "shared-child";
  const task = { childThreadId, subagentId: "follow-up", key: childThreadId };
  const pause = {
    sourceRunId: "old-child-run",
    reason: "execution_timeout",
    partialSummary: "Halfway",
    requiredNativeSessionId: null,
    canContinueInSession: true,
    remainingContinuations: 1,
  } as const;
  const pausedPage = makeSummary({
    ...task,
    threadId,
    status: "waiting",
    phase: "interrupted",
    workState: "paused",
    pause,
    lifecycle: { phase: "paused", atMs: T0_MS },
    completedAtMs: null,
  });
  const intermediate = makeTelemetry({
    ...task,
    owningThreadId: threadId,
    phase: "starting",
    workState: "paused",
    pause,
    lifecycle: { phase: "paused", atMs: T0_MS },
    updatedAtMs: T0_MS + 60_000,
  });
  const resumedAt = T0_MS + 1;
  const lateRun = makeTelemetry({
    ...task,
    owningThreadId: threadId,
    phase: "interrupted",
    lifecycle: { phase: "working", atMs: resumedAt },
    updatedAtMs: T0_MS + 120_000,
  });
  const resumed = makeSubagentRecord({
    id: task.subagentId,
    threadId,
    childThreadId,
    status: "running",
    completedAt: null,
    updatedAt: new Date(resumedAt).toISOString(),
  });

  it.each([
    {
      event: "child starts before the parent commits",
      telemetry: intermediate,
      projection: null,
      paused: true,
      phase: "interrupted",
    },
    {
      event: "parent commits with the intermediate frame still cached",
      telemetry: intermediate,
      projection: makeFleetProjection(threadId, [resumed]),
      paused: false,
      phase: "starting",
    },
    {
      event: "the old child run interrupts after the resume",
      telemetry: lateRun,
      projection: makeFleetProjection(threadId, [resumed]),
      paused: false,
      phase: "thinking",
    },
  ])("$event", ({ telemetry, projection, paused, phase }) => {
    const telemetryByKey = { [childThreadId]: telemetry };
    const [agent] = selectFleetAgentsForThread({
      threadId,
      telemetryByKey,
      projection,
      summaries: [pausedPage],
    });
    expect(agent).toMatchObject({
      status: paused ? "waiting" : "running",
      phase,
      isPaused: paused,
      isActive: !paused,
      isStopped: false,
      pause: paused ? pause : null,
      completedAtMs: null,
    });
    expect(selectPausedTaskParentThreadIds(telemetryByKey).has(threadId)).toBe(
      telemetry === intermediate,
    );
    expect(
      hasPausedDelegatedTask(
        {
          activeThread: { ...createInitialActiveThreadState(), threadId, projection },
          subagentTelemetryByKey: telemetryByKey,
          threadSubagentsByThreadId: {
            [threadId]: { entries: [pausedPage], nextCursor: null, loading: false, loaded: true },
          },
        },
        threadId,
      ),
    ).toBe(paused);
  });

  it.each(["stopping_for_timeout", "cancelling"] as const)(
    "keeps %s active when the runtime interrupts",
    (phase) => {
      const [agent] = selectFleetAgentsForThread({
        threadId,
        projection: null,
        summaries: [pausedPage],
        telemetryByKey: { [childThreadId]: { ...lateRun, lifecycle: { phase, atMs: resumedAt } } },
      });
      expect(agent).toMatchObject({
        status: "running",
        phase: "thinking",
        isActive: true,
        isPaused: false,
      });
    },
  );

  it.each(["cancelled", "interrupted", "rolled_back"] as const)(
    "keeps a telemetry-only settlement's exact %s outcome",
    (outcome) => {
      const [agent] = selectFleetAgentsForThread({
        threadId,
        projection: null,
        summaries: [],
        telemetryByKey: {
          [childThreadId]: {
            ...lateRun,
            lifecycle: { phase: "settled", outcome, atMs: resumedAt },
          },
        },
      });
      expect(agent).toMatchObject({
        status: outcome,
        phase: "interrupted",
        isActive: false,
        isStopped: true,
      });
    },
  );

  it("reconciles equal timestamps by settlement then source, with the winning pause details", () => {
    const select = (page: WireOrchestrationV2SubagentSummary) =>
      selectFleetAgentsForThread({
        threadId,
        projection: null,
        summaries: [page],
        telemetryByKey: { [childThreadId]: intermediate },
      })[0];
    expect(
      select({ ...pausedPage, pause: { ...pause, sourceRunId: "stale-page" } })?.pause,
    ).toEqual(pause);
    expect(
      select({
        ...pausedPage,
        lifecycle: { phase: "settled", outcome: "cancelled", atMs: T0_MS },
        completedAtMs: T0_MS,
      }),
    ).toMatchObject({ status: "cancelled", isPaused: false, pause: null, completedAtMs: T0_MS });
  });

  it("keeps a late acknowledgement for the earlier task out of the follow-up's lifecycle", () => {
    const earlier = makeSummary({
      ...task,
      subagentId: "earlier",
      threadId,
      lifecycle: { phase: "settled", outcome: "completed", atMs: resumedAt + 100 },
    });
    const agents = selectFleetAgentsForThread({
      threadId,
      projection: makeFleetProjection(threadId, [resumed]),
      summaries: mergeSubagentSummaryPages([pausedPage], [earlier]),
      telemetryByKey: { [childThreadId]: lateRun },
    });
    expect(agents).toHaveLength(2);
    expect(new Set(agents.map((agent) => agent.key)).size).toBe(2);
    expect(agents.find((agent) => agent.subagentId === "earlier")?.status).toBe("completed");
    expect(agents.find((agent) => agent.subagentId === task.subagentId)).toMatchObject({
      status: "running",
      isActive: true,
      isPaused: false,
    });
  });
});

function makeTelemetry(
  overrides: Partial<WireSubagentTelemetryEntry> & {
    readonly key: string;
    readonly subagentId: string;
    readonly owningThreadId: string;
  },
): WireSubagentTelemetryEntry {
  return {
    parentThreadId: overrides.owningThreadId,
    childThreadId: null,
    origin: "app_owned",
    waveId: "run-1:wave-0",
    role: "reviewer",
    title: "Reviewer",
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.1-sol",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Repo",
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Reviewing diff",
    latestSnippet: "Checking edge cases",
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 1_000,
    completedAtMs: null,
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<WireOrchestrationV2SubagentSummary> & {
    readonly key: string;
    readonly subagentId: string;
    readonly threadId: string;
  },
): WireOrchestrationV2SubagentSummary {
  return {
    runId: "run-1",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    waveId: "run-1:wave-0",
    role: "reviewer",
    title: "Summary Title",
    model: "gpt-6.1-sol",
    status: "completed",
    phase: "completed",
    promptPreview: "Audit the patch",
    resultPreview: "APPROVE",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    pendingActionCount: 0,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 5_000,
    completedAtMs: T0_MS + 5_000,
    ...overrides,
  };
}

function makeFleetProjection(
  threadId: string,
  subagents: ReadonlyArray<WireOrchestrationV2Subagent>,
  turnItems: ReadonlyArray<WireOrchestrationV2SubagentTurnItem> = [],
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {
      subagents,
      turnItems,
      visibleTurnItems: makeLocalTurnItems(turnItems, threadId),
    },
    CODEX_SOL_THREAD,
  );
}

describe("fleetReducer", () => {
  it("exposes workspace results, flatline stamps, and child-shell wait signals on seats", () => {
    const workspace = {
      status: "ready" as const,
      branch: "hobotnica/seat-a",
      worktreePath: "/wt/seat-a",
      baseCommitSha: "a".repeat(40),
      headCommitSha: "b".repeat(40),
      commitCount: 3,
      dirtyFileCount: 2,
      diffStat: " 3 files changed, 412 insertions(+), 88 deletions(-)",
    };
    const projection = makeFleetProjection("ws-root", [
      makeSubagentRecord({
        id: "seat-a",
        threadId: "ws-root",
        childThreadId: "child-a",
        status: "running",
        workspace,
      }),
    ]);
    const telemetry = makeTelemetry({
      key: "child-a",
      subagentId: "seat-a",
      owningThreadId: "ws-root",
      childThreadId: "child-a",
      lastTurnActivityAtMs: T0_MS + 5_000,
    });
    const state = {
      activeThread: { ...createInitialActiveThreadState(), projection },
      subagentTelemetryByKey: { [telemetry.key]: telemetry },
      threadSubagentsByThreadId: {},
    };
    const [seat] = selectThreadFleet(state, "ws-root");
    expect(seat?.workspace).toEqual(workspace);
    expect(seat?.lastTurnActivityAtMs).toBe(T0_MS + 5_000);
    expect(seat?.pendingBackgroundTasks).toBeUndefined();
    expect(seat?.blockedOnThreadWait).toBeUndefined();
    expect(seat?.activeSubagentCount).toBeUndefined();

    const quietShell = { threadsById: { "child-a": makeThreadShell("child-a") } };
    const quiet = selectThreadFleet({ ...state, shell: quietShell }, "ws-root");
    expect(quiet).toBe(selectThreadFleet(state, "ws-root"));

    const childShell = makeThreadShell("child-a", {
      blockedOnThreadWait: true,
      pendingBackgroundTasks: [{ kind: "background_task", taskId: "task-1" }],
      activeSubagentCount: 2,
    });
    const readChild = vi.fn(() => childShell);
    const shell = {
      threadsById: {
        get "child-a"() {
          return readChild();
        },
      },
    };
    const waiting = selectThreadFleet({ ...state, shell }, "ws-root");
    expect(selectThreadFleet({ ...state, shell }, "ws-root")).toBe(waiting);
    expect(readChild).toHaveBeenCalledOnce();
    expect(waiting[0]).toMatchObject({
      pendingBackgroundTasks: 1,
      blockedOnThreadWait: true,
      activeSubagentCount: 2,
    });
    expect(
      selectThreadFleet({ ...state, shell: { threadsById: { ...shell.threadsById } } }, "ws-root"),
    ).toBe(waiting);
  });

  it("derives one fleet per input version and reuses unchanged agents across updates", () => {
    const workingSet: WireSubagentTelemetryEntry["workingSet"] = [];
    const readWorkingSet = vi.fn(() => workingSet);
    const child = makeTelemetry({ key: "child", subagentId: "child", owningThreadId: "root" });
    const sibling = makeTelemetry({
      key: "sibling",
      subagentId: "sibling",
      owningThreadId: "root",
    });
    const other = makeTelemetry({
      key: "other",
      subagentId: "other",
      owningThreadId: "other-root",
    });
    const telemetryByKey = {
      child: {
        ...child,
        get workingSet() {
          return readWorkingSet();
        },
      },
      sibling,
      other,
    };
    const input = {
      threadId: "root",
      telemetryByKey,
      summaries: [],
      projection: makeFleetProjection("root", [], []),
    };
    const fleet = selectFleetAgentsForThread(input);
    for (let caller = 0; caller < 7; caller += 1) {
      expect(selectFleetAgentsForThread({ ...input, summaries: [] })).toBe(fleet);
    }
    expect(readWorkingSet).toHaveBeenCalledTimes(1);

    const unrelatedUpdate = {
      ...telemetryByKey,
      other: { ...other, latestSnippet: "New snippet" },
    };
    expect(selectFleetAgentsForThread({ ...input, telemetryByKey: unrelatedUpdate })).toBe(fleet);
    expect(readWorkingSet).toHaveBeenCalledTimes(1);

    const relevantUpdate = {
      ...unrelatedUpdate,
      sibling: { ...sibling, phase: "completed" as const },
    };
    const updated = selectFleetAgentsForThread({ ...input, telemetryByKey: relevantUpdate });
    expect(updated).not.toBe(fleet);
    expect(updated.find((agent) => agent.key === "child")).toBe(
      fleet.find((agent) => agent.key === "child"),
    );
    expect(updated.find((agent) => agent.key === "sibling")?.phase).toBe("completed");
    expect(selectFleetAgentsForThread({ ...input, telemetryByKey: relevantUpdate })).toBe(updated);
    expect(selectFleetAgentsForThread(input)).toBe(fleet);
    expect(selectFleetAgentsForThread({ ...input, telemetryByKey: relevantUpdate })).toBe(updated);
    expect(readWorkingSet).toHaveBeenCalledTimes(2);
  });

  it("reuses wave groups whose seats did not change, per filter and shell set", () => {
    const seat = (key: string, waveId: string, startedAtMs: number) =>
      makeTelemetry({
        key,
        subagentId: key,
        childThreadId: key,
        owningThreadId: "root",
        waveId,
        startedAtMs,
      });
    const telemetryByKey = {
      first: seat("first", "wave-a", T0_MS),
      second: seat("second", "wave-b", T0_MS + 1_000),
    };
    const input = { threadId: "root", telemetryByKey, summaries: [], projection: null };
    const agents = selectFleetAgentsForThread(input);
    const waves = groupFleetAgentsByWave(agents, "all", {});
    expect(waves.map((wave) => wave.waveId)).toEqual(["wave-b", "wave-a"]);

    const asking = {
      second: { id: "second", pendingOperatorActionCount: 1 } as WireOrchestrationV2ThreadShell,
    };
    const askingWaves = groupFleetAgentsByWave(agents, "all", asking);
    expect(askingWaves[0]?.needsYouCount).toBe(1);
    expect(askingWaves[0]).not.toBe(waves[0]);
    expect(askingWaves[1]).toBe(waves[1]);
    // Interleaved callers do not evict each other's groups.
    expect(groupFleetAgentsByWave(agents, "all", {})).toBe(waves);
    expect(groupFleetAgentsByWave(agents, "all", { ...asking })).toBe(askingWaves);

    const settled = groupFleetAgentsByWave(
      selectFleetAgentsForThread({
        ...input,
        telemetryByKey: {
          ...telemetryByKey,
          second: { ...telemetryByKey.second, phase: "completed" as const },
        },
      }),
    );
    expect(settled[0]?.completedCount).toBe(1);
    expect(settled[1]).toBe(waves[1]);

    expect(groupFleetAgentsByWave([])).toBe(groupFleetAgentsByWave([]));
    expect(groupFleetAgentsByWave(agents, "failed")).toBe(groupFleetAgentsByWave([]));
  });

  it("shares groups across growing fleets but bounds list versions per input", () => {
    const telemetryByKey = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => {
        const key = "child-" + i;
        return [
          key,
          makeTelemetry({
            key,
            subagentId: key,
            childThreadId: key,
            owningThreadId: "root",
            waveId: "wave-" + i,
            startedAtMs: T0_MS + i,
          }),
        ] as const;
      }),
    );
    const agents = selectFleetAgentsForThread({
      threadId: "root",
      telemetryByKey,
      summaries: [],
      projection: null,
    }).toSorted((a, b) => a.startedAtMs - b.startedAtMs);

    const lists = agents.map((_, i) => groupFleetAgentsByWave(agents.slice(0, i + 1)));
    const latest = groupFleetAgentsByWave(agents);
    expect(latest).toHaveLength(24);
    for (const [i, list] of lists.entries()) {
      expect(list[0]).toBe(latest[latest.length - 1 - i]);
      // Reusing a wave as the head of a new input cannot retrieve the old list.
      expect(groupFleetAgentsByWave(agents.slice(0, i + 1))).not.toBe(list);
    }

    // Vary two waves so neither individual group's six-version limit drives eviction.
    const variant = (i: number) =>
      groupFleetAgentsByWave(agents, "all", {
        "child-0": makeThreadShell("child-0", { pendingOperatorActionCount: i % 3 }),
        "child-1": makeThreadShell("child-1", { pendingOperatorActionCount: Math.floor(i / 3) }),
      });
    const versions = Array.from({ length: 6 }, (_, i) => variant(i));
    expect(versions[0]).toBe(latest);
    expect(variant(0)).toBe(latest);
    variant(6);
    expect(variant(1)).toBe(versions[1]);
    const rebuilt = variant(0);
    expect(rebuilt).not.toBe(latest);
    rebuilt.forEach((group, index) => expect(group).toBe(latest[index]));
  });

  it("keeps a signalled seat by identity while only its sibling changes", () => {
    const telemetry = (key: string) =>
      makeTelemetry({ key, subagentId: key, childThreadId: key, owningThreadId: "root" });
    const base = {
      activeThread: createInitialActiveThreadState(),
      threadSubagentsByThreadId: {},
      shell: {
        threadsById: {
          waiting: {
            id: "waiting",
            blockedOnThreadWait: true,
          } as WireOrchestrationV2ThreadShell,
        },
      },
    };
    const subagentTelemetryByKey = {
      waiting: telemetry("waiting"),
      sibling: telemetry("sibling"),
    };
    const seat = (state: Parameters<typeof selectThreadFleet>[0]) =>
      selectThreadFleet(state, "root").find((agent) => agent.key === "waiting");
    const before = seat({ ...base, subagentTelemetryByKey });
    expect(before?.blockedOnThreadWait).toBe(true);
    expect(
      seat({
        ...base,
        subagentTelemetryByKey: {
          ...subagentTelemetryByKey,
          sibling: { ...subagentTelemetryByKey.sibling, latestSnippet: "Next" },
        },
      }),
    ).toBe(before);
  });

  it("merges live telemetry, durable summaries, and projection subagents/turnItems without dropping provider_native children", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      // Root thread entry must be ignored.
      "thread-1": makeTelemetry({
        key: "thread-1",
        subagentId: "thread-1",
        owningThreadId: "thread-1",
        parentThreadId: null,
        origin: "root",
      }),
      // Unrelated thread child must be ignored.
      "child-other": makeTelemetry({
        key: "child-other",
        subagentId: "sub-other",
        owningThreadId: "thread-2",
        childThreadId: "child-other",
      }),
      // Live app_owned child overlaying durable summary.
      "child-codex": makeTelemetry({
        key: "child-codex",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-codex",
        origin: "app_owned",
        waveId: "run-2:wave-0",
        role: "security",
        title: "Codex Security (xhigh)",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.1-sol",
        phase: "tool_running",
        activeToolName: "bash",
        currentActivityLabel: "Running vp test",
        latestSnippet: "32 tests passed",
        workingSet: [{ path: "src/auth.ts", op: "read", at: T0_MS + 20_000, source: "push" }],
        tokenUsage: { totalTokens: 4_200 },
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-codex",
            requestId: "req-1",
            audience: "operator",
            summary: "Run migration",
            awaitingSinceMs: T0_MS + 21_000,
          },
        ],
        startedAtMs: T0_MS + 10_000,
        updatedAtMs: T0_MS + 25_000,
      }),
      // Live provider_native child with childThreadId = null.
      "thread-1:sub-native": makeTelemetry({
        key: "thread-1:sub-native",
        subagentId: "sub-native",
        owningThreadId: "thread-1",
        childThreadId: null,
        origin: "provider_native",
        waveId: "run-2:wave-0",
        role: "explorer",
        title: "Claude Explorer",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        nativeSessionId: "native-sess-99",
        phase: "thinking",
        startedAtMs: T0_MS + 11_000,
        updatedAtMs: T0_MS + 24_000,
      }),
    };

    const summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [
      makeSummary({
        key: "child-codex",
        subagentId: "sub-1",
        threadId: "thread-1",
        runId: "run-2",
        childThreadId: "child-codex",
        waveId: "run-2:wave-0",
        status: "running",
        phase: "starting",
        promptPreview: "Review auth surface",
        startedAtMs: T0_MS + 10_000,
        updatedAtMs: T0_MS + 15_000,
        completedAtMs: null,
      }),
      // Historical completed wave 1 child only present in durable summaries + projection.
      makeSummary({
        key: "child-gemini",
        subagentId: "sub-old",
        threadId: "thread-1",
        runId: "run-1",
        origin: "app_owned",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        childThreadId: "child-gemini",
        waveId: "run-1:wave-0",
        role: "architect",
        title: "Gemini Architect",
        model: "gemini-3.5-pro",
        status: "failed",
        phase: "failed",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 4_000,
        completedAtMs: T0_MS + 4_000,
      }),
    ];

    const projection = makeFleetProjection(
      "thread-1",
      [
        {
          id: "sub-old",
          threadId: "thread-1",
          runId: "run-1",
          parentNodeId: "node-1",
          origin: "app_owned",
          createdBy: "agent",
          driver: "antigravity",
          providerInstanceId: "antigravity",
          providerThreadId: null,
          childThreadId: "child-gemini",
          nativeTaskRef: null,
          prompt: "Review layout architecture",
          title: "Gemini Architect",
          model: "gemini-3.5-pro",
          modelSelection: {
            instanceId: "antigravity",
            model: "gemini-3.5-pro",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          status: "failed",
          result: "## Verdict\nBLOCK\n\n## Blockers\n- Layout overflow on narrow viewport",
          startedAt: T0,
          completedAt: "2026-11-27T10:00:04.000Z",
          updatedAt: "2026-11-27T10:00:04.000Z",
        },
      ],
      [
        {
          type: "subagent",
          id: "item-sub-old",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Gemini Architect",
          startedAt: T0,
          completedAt: "2026-11-27T10:00:04.000Z",
          updatedAt: "2026-11-27T10:00:04.000Z",
          subagentId: "sub-old",
          origin: "app_owned",
          driver: "antigravity",
          providerInstanceId: "antigravity",
          childThreadId: "child-gemini",
          prompt: "Review layout architecture",
          result: "## Verdict\nBLOCK",
        },
      ],
    );

    const agents = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey,
      summaries,
      projection,
    });

    expect(agents).toHaveLength(3);

    const codex = agents.find((a) => a.key === "child-codex")!;
    expect(codex.isActive).toBe(true);
    expect(codex.isFailed).toBe(false);
    expect(codex.activeToolName).toBe("bash");
    expect(codex.effort).toBe("xhigh");
    expect(codex.pendingActionCount).toBe(1);
    expect(codex.toolCount).toBe(1);
    expect(codex.promptPreview).toBe("Review auth surface");

    const nativeChild = agents.find((a) => a.key === "sub-native")!;
    expect(nativeChild.origin).toBe("provider_native");
    expect(nativeChild.childThreadId).toBeNull();
    expect(nativeChild.nativeSessionId).toBe("native-sess-99");
    expect(nativeChild.isActive).toBe(true);

    const gemini = agents.find((a) => a.key === "child-gemini")!;
    expect(gemini.isActive).toBe(false);
    expect(gemini.isFailed).toBe(true);
    expect(gemini.effort).toBe("high");
    expect(gemini.turnItemId).toBe("item-sub-old");
    expect(gemini.fullResult).toContain("Layout overflow");

    // Waves numbered chronologically (1..2) and returned reverse-chronologically (Wave 2 first).
    const allWaves = groupFleetAgentsByWave(agents, "all");
    expect(allWaves.map((w) => [w.waveNumber, w.label, w.totalCount])).toEqual([
      [2, "Wave 2", 2],
      [1, "Wave 1", 1],
    ]);
    expect(allWaves[0]!.activeCount).toBe(2);
    expect(allWaves[0]!.needsYouCount).toBe(1);
    expect(allWaves[1]!.failedCount).toBe(1);

    // Filtering preserves original wave numbers and metadata while omitting empty waves.
    const failedWaves = groupFleetAgentsByWave(agents, "failed");
    expect(failedWaves).toHaveLength(1);
    expect(failedWaves[0]!.waveNumber).toBe(1);
    expect(failedWaves[0]!.label).toBe("Wave 1");
    expect(failedWaves[0]!.agents.map((a) => a.key)).toEqual(["child-gemini"]);

    const activeWaves = groupFleetAgentsByWave(agents, "active");
    expect(activeWaves).toHaveLength(1);
    expect(activeWaves[0]!.waveNumber).toBe(2);
    expect(activeWaves[0]!.totalCount).toBe(2);
    expect(activeWaves[0]!.activeCount).toBe(2);

    const item = projection.turnItems.find((item) => item.type === "subagent")!;
    const input = {
      threadId: item.threadId,
      telemetryByKey: {},
      summaries: [],
      projection: { ...projection, subagents: [] },
    };
    expect(selectFleetAgentsForThread(input)[0]?.fullResult).toBe(item.result);
    const updated = applyThreadStreamItem(
      {
        ...createInitialActiveThreadState(),
        threadId: item.threadId,
        projection: input.projection,
      },
      item.threadId,
      {
        kind: "event",
        sequence: 1,
        event: {
          type: "turn-item.updated",
          id: "updated-subagent-result",
          threadId: item.threadId,
          occurredAt: T0,
          payload: { ...item, result: "Updated review" },
        },
      },
    );
    expect(
      selectFleetAgentsForThread({ ...input, projection: updated.projection })[0]?.fullResult,
    ).toBe("Updated review");
  });

  it("reads a GLM subagent's thought_level as its effort", () => {
    const projection = makeFleetProjection("thread-1", [
      {
        id: "sub-glm",
        threadId: "thread-1",
        runId: "run-1",
        parentNodeId: "node-1",
        origin: "app_owned",
        createdBy: "agent",
        driver: "acpRegistry",
        providerInstanceId: "glm-acp",
        providerThreadId: null,
        childThreadId: "child-glm",
        nativeTaskRef: null,
        prompt: "Review the diff",
        title: "GLM Reviewer",
        model: "glm-5.4",
        modelSelection: {
          instanceId: "glm-acp",
          model: "glm-5.4",
          options: [{ id: "thought_level", value: "High" }],
        },
        status: "running",
        result: null,
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
      },
    ]);

    const [glm] = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey: {},
      summaries: [],
      projection,
    });

    expect(glm?.effort).toBe("high");
  });

  it("parses council verdicts, extracts headings outside code fences, matches section keys, and builds digest", () => {
    const codexMd = [
      "**Verdict:** BLOCK",
      "",
      "## 1. Blockers (2)",
      "### Auth cookie missing SameSite",
      "- Set SameSite=Lax on session cookie.",
      "### Race condition in stream close",
      "- Guard requestId before clearing handle.",
      "",
      "## Major Findings (1)",
      "- Add backoff cap on reconnect.",
      "",
      "## Minor / Nits",
      "- None",
      "",
      "```markdown",
      "## Fake Heading Inside Fence",
      "```",
    ].join("\n");

    const claudeMd = [
      "## Verdict",
      "APPROVE",
      "",
      "## Blockers",
      "None.",
      "",
      "## Majors",
      "| File | Issue |",
      "| --- | --- |",
      "| store.ts | Clear retry timer on signOut |",
      "",
      "## Minors",
      "1. Rename helper for clarity.",
      "2. Export return type.",
    ].join("\n");

    const codexVerdict = parseCouncilVerdict(codexMd);
    expect(codexVerdict).toEqual({
      label: "BLOCK",
      kind: "block",
      blockersCount: 2,
      majorsCount: 1,
      minorsCount: 0,
    });

    const claudeVerdict = parseCouncilVerdict(claudeMd);
    expect(claudeVerdict).toEqual({
      label: "APPROVE",
      kind: "approve",
      blockersCount: 0,
      majorsCount: 1,
      minorsCount: 2,
    });

    expect(parseCouncilVerdict("")).toEqual({
      label: "Pending",
      kind: "neutral",
      blockersCount: 0,
      majorsCount: 0,
      minorsCount: 0,
    });

    const codexHeadings = extractMarkdownHeadings(codexMd);
    expect(codexHeadings.some((h) => h.text.includes("Fake Heading"))).toBe(false);
    expect(codexHeadings.map((h) => h.normalizedKey)).toContain("blockers");
    expect(codexHeadings.map((h) => h.normalizedKey)).toContain("major findings");

    const claudeHeadings = extractMarkdownHeadings(claudeMd);
    expect(findMatchingHeadingKey(claudeHeadings, "blocker")).toBe("blockers");
    expect(findMatchingHeadingKey(codexHeadings, "majors")).toBe("major findings");
    expect(findMatchingHeadingKey(claudeHeadings, "major findings")).toBe("majors");
    expect(findMatchingHeadingKey(claudeHeadings, "nonexistent")).toBeNull();

    const [codexEntry, claudeEntry] = selectFleetAgentsForThread({
      threadId: "t1",
      telemetryByKey: {},
      summaries: [
        makeSummary({
          key: "c1",
          subagentId: "s1",
          threadId: "t1",
          childThreadId: "c1",
          title: "Codex Seat",
          driver: "codex",
          model: "gpt-6.1-sol",
        }),
        makeSummary({
          key: "c2",
          subagentId: "s2",
          threadId: "t1",
          childThreadId: "c2",
          title: "Claude Seat",
          driver: "claudeAgent",
          model: "claude-opus-5-5",
        }),
      ],
      projection: null,
    });

    const digest = buildCouncilCompareDigest([
      { entry: codexEntry!, verdict: codexVerdict, markdown: codexMd },
      { entry: claudeEntry!, verdict: claudeVerdict, markdown: claudeMd },
    ]);

    expect(digest).toContain("## Council Compare Digest");
    expect(digest).toContain("| Codex Seat | Codex · gpt-6.1-sol | BLOCK | 2 | 1 | 0 |");
    expect(digest).toContain("| Claude Seat | Claude · claude-opus-5-5 | APPROVE | 0 | 1 | 2 |");
    expect(digest).toContain("- **[Blocker]** Auth cookie missing SameSite");
    expect(digest).toContain("- **[Major]** Add backoff cap on reconnect.");
    expect(digest).toContain("- **[Major]** store.ts: Clear retry timer on signOut");
  });

  it("uses 1-based runId:wave-1 fallback waveId and rebinds all map keys when merging two buckets", () => {
    // 1. Projection-only agent without telemetry/summary waveId matches server 1-based `${runId}:wave-1`.
    const projectionOnly = makeFleetProjection("thread-wave", [
      {
        id: "sub-proj",
        threadId: "thread-wave",
        runId: "run-7",
        parentNodeId: "node-1",
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: "child-proj",
        nativeTaskRef: null,
        prompt: "Audit",
        title: "Projection Agent",
        model: "gpt-6.1-sol",
        status: "running",
        result: null,
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
      },
    ]);
    const sameWaveTelemetry: Record<string, WireSubagentTelemetryEntry> = {
      "child-tel": makeTelemetry({
        key: "child-tel",
        subagentId: "sub-tel",
        owningThreadId: "thread-wave",
        childThreadId: "child-tel",
        waveId: "run-7:wave-1",
        startedAtMs: T0_MS + 100,
        updatedAtMs: T0_MS + 500,
      }),
    };
    const waveAgents = selectFleetAgentsForThread({
      threadId: "thread-wave",
      telemetryByKey: sameWaveTelemetry,
      summaries: [],
      projection: projectionOnly,
    });
    expect(waveAgents.find((agent) => agent.subagentId === "sub-proj")?.waveId).toBe(
      "run-7:wave-1",
    );
    const groupedWaves = groupFleetAgentsByWave(waveAgents, "all");
    expect(groupedWaves).toHaveLength(1);
    expect(groupedWaves[0]!.totalCount).toBe(2);

    // 2. Bucket merge rebinds every map key pointing to either dropped/replaced bucket so subsequent updates are never orphaned.
    const mergeProjection = makeFleetProjection(
      "thread-merge",
      [
        // Bucket A created with subagentId="sub-alias" + childThreadId="child-1"
        // Bucket B created with subagentId="sub-real" + childThreadId=null
        // Third record (turnItem) merges Bucket A and Bucket B via subagentId="sub-real" + childThreadId="child-1".
        {
          id: "sub-real",
          threadId: "thread-merge",
          runId: "run-1",
          parentNodeId: "node-1",
          origin: "app_owned",
          createdBy: "agent",
          driver: "codex",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Check merge",
          title: "Real Agent",
          model: "gpt-6.1-sol",
          status: "running",
          result: null,
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
        },
      ],
      [
        {
          type: "subagent",
          id: "item-merge-1",
          threadId: "thread-merge",
          runId: "run-1",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: "Real Agent",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          subagentId: "sub-real",
          origin: "app_owned",
          driver: "codex",
          providerInstanceId: "codex",
          childThreadId: "child-1",
          prompt: "Check merge",
          result: null,
        },
      ],
    );

    const mergedAgents = selectFleetAgentsForThread({
      threadId: "thread-merge",
      summaries: [
        // Seeds Bucket A under subagentId="sub-alias", childThreadId="child-1"
        makeSummary({
          key: "child-1",
          subagentId: "sub-alias",
          threadId: "thread-merge",
          childThreadId: "child-1",
          waveId: "run-1:wave-1",
          status: "running",
          phase: "starting",
          updatedAtMs: T0_MS + 1_000,
          completedAtMs: null,
        }),
      ],
      projection: mergeProjection,
      telemetryByKey: {
        // Arrives AFTER the merge referencing the old alias key ("sub-alias") without childThreadId!
        "thread-merge:sub-alias": makeTelemetry({
          key: "thread-merge:sub-alias",
          subagentId: "sub-alias",
          owningThreadId: "thread-merge",
          childThreadId: null,
          waveId: "run-1:wave-1",
          phase: "tool_running",
          activeToolName: "rg",
          currentActivityLabel: "Merged telemetry preserved",
          updatedAtMs: T0_MS + 3_000,
        }),
      },
    });

    expect(mergedAgents).toHaveLength(1);
    expect(mergedAgents[0]!.subagentId).toBe("sub-real");
    expect(mergedAgents[0]!.childThreadId).toBe("child-1");
    expect(mergedAgents[0]!.activeToolName).toBe("rg");
    expect(mergedAgents[0]!.currentActivityLabel).toBe("Merged telemetry preserved");
  });

  it("correlates delegate_task dynamic tools to waves by ID and refuses to fold failed, pending, special, or ambiguous rows", () => {
    const makeDynamicTool = (
      overrides: Partial<WireOrchestrationV2DynamicToolTurnItem> & {
        readonly id: string;
        readonly toolName: string | null;
      },
    ): WireOrchestrationV2DynamicToolTurnItem => ({
      type: "dynamic_tool",
      threadId: "thread-council",
      runId: "run-10",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: overrides.toolName ?? "Tool",
      startedAt: T0,
      completedAt: "2026-11-27T10:00:02.000Z",
      updatedAt: "2026-11-27T10:00:02.000Z",
      input: { task: "Review diff" },
      output: undefined,
      ...overrides,
    });

    // Real 6-agent wave shape: 2 native Codex subagents + 4 Claude app_owned delegated subagents.
    const sixAgentSummaries: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [
      makeSummary({
        key: "native-codex-1",
        subagentId: "native-codex-1",
        threadId: "thread-council",
        runId: "run-10",
        origin: "provider_native",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: null,
        waveId: "run-10:wave-1",
        title: "Codex Native 1",
        startedAtMs: T0_MS + 100,
      }),
      makeSummary({
        key: "native-codex-2",
        subagentId: "native-codex-2",
        threadId: "thread-council",
        runId: "run-10",
        origin: "provider_native",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: null,
        waveId: "run-10:wave-1",
        title: "Codex Native 2",
        startedAtMs: T0_MS + 200,
      }),
      ...[1, 2, 3, 4].map((idx) =>
        makeSummary({
          key: `child-claude-${idx}`,
          subagentId: `sub-claude-${idx}`,
          threadId: "thread-council",
          runId: "run-10",
          origin: "app_owned",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          childThreadId: `child-claude-${idx}`,
          waveId: "run-10:wave-1",
          title: `Claude Reviewer ${idx}`,
          startedAtMs: T0_MS + 300 + idx * 50,
        }),
      ),
    ];

    const agents = selectFleetAgentsForThread({
      threadId: "thread-council",
      telemetryByKey: {},
      summaries: sixAgentSummaries,
      projection: null,
    });
    const waves = groupFleetAgentsByWave(agents, "all");
    expect(waves).toHaveLength(1);
    expect(waves[0]!.totalCount).toBe(6);

    const lookups = buildDelegationWaveLookups(waves);

    // Tool name matchers cover bare names and dotted/colon/underscore/slash/hyphen prefixes.
    const delegate1 = makeDynamicTool({
      id: "tool-del-1",
      toolName: "hobotnica-direct.delegate_task",
      output: { taskId: "sub-claude-1", childThreadId: "child-claude-1" },
    });
    const delegate2 = makeDynamicTool({
      id: "tool-del-2",
      toolName: "mcp__hobotnica__delegate_task",
      output: JSON.stringify({ taskId: "sub-claude-2" }),
    });
    const delegate3 = makeDynamicTool({
      id: "tool-del-3",
      toolName: "hobotnica:delegate_task",
      output: { content: [{ type: "text", text: JSON.stringify({ subagentId: "sub-claude-3" }) }] },
    });
    const delegate4 = makeDynamicTool({
      id: "tool-del-4",
      toolName: "delegate_task",
      output: { structuredContent: { threadId: "child-claude-4", childNodeId: "node-4" } },
    });
    const capabilitiesLookup = makeDynamicTool({
      id: "tool-caps-1",
      toolName: "hobotnica-direct.orchestrator_capabilities",
      output: { providers: [] },
    });
    const unrelatedTool = makeDynamicTool({
      id: "tool-other",
      toolName: "hobotnica-direct.delegate_task_status",
      output: { taskId: "sub-claude-1" },
    });

    expect(isDelegationLaunchToolItem(delegate1)).toBe(true);
    expect(isDelegationLaunchToolItem(delegate2)).toBe(true);
    expect(isDelegationLaunchToolItem(delegate3)).toBe(true);
    expect(isDelegationLaunchToolItem(delegate4)).toBe(true);
    expect(isDelegationLaunchToolItem(capabilitiesLookup)).toBe(false);
    expect(isDelegationLaunchToolItem(unrelatedTool)).toBe(false);
    expect(isCapabilitiesLookupToolItem(capabilitiesLookup)).toBe(true);
    expect(isCapabilitiesLookupToolItem(delegate1)).toBe(false);

    // All 4 Claude delegation launches match the single 6-agent wave via exact 1:1 ID correlation.
    for (const launch of [delegate1, delegate2, delegate3, delegate4]) {
      expect(matchDelegationToolToWave(launch, lookups)?.waveId).toBe("run-10:wave-1");
    }

    // extractDelegatedTaskIds handles structured, JSON string, malformed string, and cyclic objects safely.
    expect(extractDelegatedTaskIds({ taskId: "t-1", childNodeId: "n-1" })).toEqual(["t-1", "n-1"]);
    expect(extractDelegatedTaskIds('{"taskId":"t-2","threadId":"th-2"}')).toEqual(["t-2", "th-2"]);
    expect(extractDelegatedTaskIds('{"taskId":"truncated...')).toEqual([]);
    expect(extractDelegatedTaskIds("plain text")).toEqual([]);
    const cyclic: Record<string, unknown> = { taskId: "cyc-1" };
    cyclic.self = cyclic;
    expect(extractDelegatedTaskIds(cyclic)).toEqual(["cyc-1"]);

    // Priority 2: truncated/omitted output falls back to waveByRunId when unambiguous.
    const truncatedLaunch = makeDynamicTool({
      id: "tool-del-trunc",
      toolName: "hobotnica-direct.delegate_task",
      output: '{"taskId":"sub-claude-1',
      outputOmitted: true,
    });
    expect(matchDelegationToolToWave(truncatedLaunch, lookups)?.waveId).toBe("run-10:wave-1");

    // Running and pending delegate_task rows fold once their wave exists, while failed/interrupted/waiting NEVER fold.
    for (const status of ["running", "pending"] as const) {
      const inFlight = makeDynamicTool({
        id: `tool-del-${status}`,
        toolName: "hobotnica-direct.delegate_task",
        status,
        output: undefined,
      });
      expect(matchDelegationToolToWave(inFlight, lookups)?.waveId).toBe("run-10:wave-1");
    }
    for (const status of ["failed", "interrupted", "waiting"] as const) {
      const nonFoldable = makeDynamicTool({
        id: `tool-del-${status}`,
        toolName: "hobotnica-direct.delegate_task",
        status,
        output: { taskId: "sub-claude-1" },
      });
      expect(matchDelegationToolToWave(nonFoldable, lookups)).toBeNull();
    }

    // Completed task_status / task_cancel / hobotnica_thread_wait calls fold when their target ID matches a wave agent.
    const statusFollowup = makeDynamicTool({
      id: "tool-status-1",
      toolName: "mcp_hobotnica_task_status",
      status: "completed",
      input: { taskId: "sub-claude-1" },
    });
    const cancelFollowup = makeDynamicTool({
      id: "tool-cancel-1",
      toolName: "hobotnica-direct.task_cancel",
      status: "completed",
      input: { taskId: "sub-claude-2" },
    });
    const waitFollowup = makeDynamicTool({
      id: "tool-wait-1",
      toolName: "mcp__hobotnica__hobotnica_thread_wait",
      status: "completed",
      input: { threadId: "child-claude-3" },
    });
    const runningStatusFollowup = makeDynamicTool({
      id: "tool-status-running",
      toolName: "task_status",
      status: "running",
      input: { taskId: "sub-claude-1" },
    });
    const unmatchedWait = makeDynamicTool({
      id: "tool-wait-other",
      toolName: "hobotnica_thread_wait",
      status: "completed",
      input: { threadId: "unrelated-thread" },
    });
    expect(matchDelegationToolToWave(statusFollowup, lookups)?.waveId).toBe("run-10:wave-1");
    expect(matchDelegationToolToWave(cancelFollowup, lookups)?.waveId).toBe("run-10:wave-1");
    expect(matchDelegationToolToWave(waitFollowup, lookups)?.waveId).toBe("run-10:wave-1");
    expect(matchDelegationToolToWave(runningStatusFollowup, lookups)).toBeNull();
    expect(matchDelegationToolToWave(unmatchedWait, lookups)).toBeNull();

    // html_render and send_to_user payloads NEVER fold even if taskId matches.
    const withHtmlRender = makeDynamicTool({
      id: "tool-del-html",
      toolName: "hobotnica-direct.delegate_task",
      output: {
        taskId: "sub-claude-1",
        htmlRender: { attachmentId: "att-1", title: "Chart", height: 300 },
      },
    });
    expect(matchDelegationToolToWave(withHtmlRender, lookups)).toBeNull();

    const withSentMessage = makeDynamicTool({
      id: "tool-del-msg",
      toolName: "hobotnica-direct.delegate_task",
      output: {
        taskId: "sub-claude-1",
        sentMessage: "Important update for user",
      },
    });
    expect(matchDelegationToolToWave(withSentMessage, lookups)).toBeNull();

    // Unmatched runId with unknown output IDs returns null.
    const unmatched = makeDynamicTool({
      id: "tool-del-unmatched",
      runId: "run-other",
      toolName: "hobotnica-direct.delegate_task",
      output: { taskId: "sub-does-not-exist" },
    });
    expect(matchDelegationToolToWave(unmatched, lookups)).toBeNull();

    // Multi-wave same-runId disambiguation:
    // - Exact ID match still resolves uniquely to wave-2.
    // - Cross-wave output IDs (ambiguous) return null.
    // - Truncated output with ambiguous runId returns null.
    const twoWaveAgents = selectFleetAgentsForThread({
      threadId: "thread-multi",
      telemetryByKey: {},
      summaries: [
        makeSummary({
          key: "child-w1",
          subagentId: "sub-w1",
          threadId: "thread-multi",
          runId: "run-shared",
          childThreadId: "child-w1",
          waveId: "run-shared:wave-1",
          startedAtMs: T0_MS,
        }),
        makeSummary({
          key: "child-w2",
          subagentId: "sub-w2",
          threadId: "thread-multi",
          runId: "run-shared",
          childThreadId: "child-w2",
          waveId: "run-shared:wave-2",
          startedAtMs: T0_MS + 5_000,
        }),
      ],
      projection: null,
    });
    const multiLookups = buildDelegationWaveLookups(groupFleetAgentsByWave(twoWaveAgents, "all"));

    const exactWave2 = makeDynamicTool({
      id: "tool-w2",
      runId: "run-shared",
      toolName: "hobotnica-direct.delegate_task",
      output: { taskId: "sub-w2" },
    });
    expect(matchDelegationToolToWave(exactWave2, multiLookups)?.waveId).toBe("run-shared:wave-2");

    const launch = makeDynamicTool({
      id: "batch",
      runId: "run-shared",
      toolName: "mcp__hobotnica__delegate_wave",
      input: { title: "Quota audit" },
      output: { waveId: "run-shared:wave-2" },
    });
    expect(isDelegationLaunchToolItem(launch)).toBe(true);
    const title = "Hobotnica reliability and cockpit improvements for tiled windows";
    expect(
      deriveWaveDisplayLabel({ label: "Wave 2", waveNumber: 2, agents: [] }, [
        { ...launch, input: { title } },
      ]),
    ).toBe(title);
    expect(matchDelegationToolToWave(launch, multiLookups)?.waveId).toBe("run-shared:wave-2");
    expect(
      matchDelegationToolToWave({ ...launch, output: { waveId: "unknown" } }, lookups),
    ).toBeNull();
    expect(matchDelegationToolToWave({ ...launch, output: undefined }, lookups)).toBeNull();
    expect(matchDelegationToolToWave({ ...launch, status: "failed" }, multiLookups)).toBeNull();
    expect(
      matchDelegationToolToWave(
        { ...launch, output: { waveId: "run-shared:wave-1", isError: true } },
        multiLookups,
      ),
    ).toBeNull();
    const followup = {
      ...launch,
      toolName: "task_status",
      input: { waveId: "run-shared:wave-1" },
      output: undefined,
    };
    expect(matchDelegationToolToWave(followup, multiLookups)?.waveId).toBe("run-shared:wave-1");
    expect(
      matchDelegationToolToWave(
        { ...followup, input: { taskIds: ["sub-w1", "sub-w2"] } },
        multiLookups,
      ),
    ).toBeNull();
    expect(
      matchDelegationToolToWave({ ...followup, input: { taskIds: ["sub-w1"] } }, multiLookups)
        ?.waveId,
    ).toBe("run-shared:wave-1");

    const ambiguousIds = makeDynamicTool({
      id: "tool-ambig-ids",
      runId: "run-shared",
      toolName: "hobotnica-direct.delegate_task",
      output: { taskId: "sub-w1", childThreadId: "child-w2" },
    });
    expect(matchDelegationToolToWave(ambiguousIds, multiLookups)).toBeNull();

    const ambiguousRunFallback = makeDynamicTool({
      id: "tool-ambig-run",
      runId: "run-shared",
      toolName: "hobotnica-direct.delegate_task",
      output: undefined,
      outputOmitted: true,
    });
    expect(matchDelegationToolToWave(ambiguousRunFallback, multiLookups)).toBeNull();
  });

  it("refuses to fold a completed delegate_task with an explicit unmatched child ID into an earlier wave sharing the same runId", () => {
    const wave1Agents = selectFleetAgentsForThread({
      threadId: "thread-same-run",
      telemetryByKey: {},
      summaries: [
        makeSummary({
          key: "child-wave-1",
          subagentId: "sub-wave-1",
          threadId: "thread-same-run",
          runId: "run-1",
          childThreadId: "child-wave-1",
          waveId: "run-1:wave-1",
          startedAtMs: T0_MS,
        }),
      ],
      projection: null,
    });
    const lookups = buildDelegationWaveLookups(groupFleetAgentsByWave(wave1Agents, "all"));
    expect(lookups.waveByRunId?.get("run-1")?.waveId).toBe("run-1:wave-1");

    const futureWaveTool: WireOrchestrationV2DynamicToolTurnItem = {
      type: "dynamic_tool",
      id: "tool-del-future-wave",
      threadId: "thread-same-run",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "delegate_task",
      toolName: "hobotnica-direct.delegate_task",
      startedAt: T0,
      completedAt: "2026-11-27T10:00:05.000Z",
      updatedAt: "2026-11-27T10:00:05.000Z",
      input: { task: "Wave 2 seat" },
      output: { taskId: "unknown-future-wave-child" },
    };
    expect(matchDelegationToolToWave(futureWaveTool, lookups)).toBeNull();

    const omittedOutputSameRun: WireOrchestrationV2DynamicToolTurnItem = {
      ...futureWaveTool,
      id: "tool-del-omitted-same-run",
      output: undefined,
      outputOmitted: true,
    };
    expect(matchDelegationToolToWave(omittedOutputSameRun, lookups)?.waveId).toBe("run-1:wave-1");
  });

  it("enforces S1/S2/S3 status semantics, W2/W4 field propagation, collision detection, wave label derivation, and non-review compare digest", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      // S1: parent-audience pending action must NOT count as needsYou.
      "child-parent-q": makeTelemetry({
        key: "child-parent-q",
        subagentId: "sub-parent-q",
        owningThreadId: "t-wave2a",
        childThreadId: "child-parent-q",
        waveId: "run-1:wave-1",
        title: "Worker Asking Parent",
        phase: "awaiting_approval",
        effort: "xhigh",
        toolCallCount: 27,
        planProgress: {
          completed: 2,
          total: 4,
          currentStep: "Run checks",
          steps: [
            { text: "Read code", status: "completed" },
            { text: "Skip legacy", status: "skipped" },
            { text: "Run checks", status: "running" },
            { text: "Summarize", status: "pending" },
          ],
        },
        workingSet: [
          { path: "./src/state/store.ts", op: "edit", at: T0_MS + 1_000, source: "push" },
          { path: "src/readme.md", op: "read", at: T0_MS + 1_100, source: "push" },
        ],
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "child-parent-q",
            requestId: "req-parent-only",
            audience: "parent",
            summary: "Should we rename the branch?",
            awaitingSinceMs: T0_MS + 2_000,
          },
        ],
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 2_000,
      }),
      // Active tool runner colliding on src/state/store.ts.
      "child-tool": makeTelemetry({
        key: "child-tool",
        subagentId: "sub-tool",
        owningThreadId: "t-wave2a",
        childThreadId: "child-tool",
        waveId: "run-1:wave-1",
        title: "Peer Editor",
        phase: "tool_running",
        activeToolName: "command_execution",
        currentActivityLabel: "pnpm test",
        latestSnippet: "Should not show while tool running",
        workingSet: [
          { path: "src\\state\\store.ts", op: "write", at: T0_MS + 1_500, source: "push" },
        ],
        startedAtMs: T0_MS + 100,
        updatedAtMs: T0_MS + 2_500,
      }),
      // Active tool runner without currentActivityLabel -> humanizes raw enum activeToolName.
      "child-raw-tool": makeTelemetry({
        key: "child-raw-tool",
        subagentId: "sub-raw-tool",
        owningThreadId: "t-wave2a",
        childThreadId: "child-raw-tool",
        waveId: "run-1:wave-1",
        title: "File Editor",
        phase: "tool_running",
        activeToolName: "file_change",
        currentActivityLabel: null,
        latestSnippet: "Hidden in tool state",
        startedAtMs: T0_MS + 150,
        updatedAtMs: T0_MS + 2_600,
      }),
      // Operator question -> tone "input", needsOperatorAttention true.
      "child-op-q": makeTelemetry({
        key: "child-op-q",
        subagentId: "sub-op-q",
        owningThreadId: "t-wave2a",
        childThreadId: "child-op-q",
        waveId: "run-1:wave-1",
        title: "Needs Operator Input",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "child-op-q",
            requestId: "req-op-q",
            audience: "operator",
            summary: "Pick deployment target",
            awaitingSinceMs: T0_MS + 2_700,
          },
        ],
        startedAtMs: T0_MS + 200,
        updatedAtMs: T0_MS + 2_700,
      }),
    };

    const summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [
      // S2: cancelled -> isStopped: true, isFailed: false.
      makeSummary({
        key: "child-cancelled",
        subagentId: "sub-cancelled",
        threadId: "t-wave2a",
        childThreadId: "child-cancelled",
        waveId: "run-1:wave-1",
        title: "Cancelled Agent",
        status: "cancelled",
        phase: "interrupted",
        startedAtMs: T0_MS + 300,
        updatedAtMs: T0_MS + 3_000,
        completedAtMs: T0_MS + 3_000,
      }),
      // S2: interrupted -> isStopped: true, isFailed: false.
      makeSummary({
        key: "child-interrupted",
        subagentId: "sub-interrupted",
        threadId: "t-wave2a",
        childThreadId: "child-interrupted",
        waveId: "run-1:wave-1",
        title: "Interrupted Agent",
        status: "interrupted",
        phase: "interrupted",
        startedAtMs: T0_MS + 400,
        updatedAtMs: T0_MS + 3_100,
        completedAtMs: T0_MS + 3_100,
      }),
      // S2 + W2: genuine failure with failureSummary + failureClass + summary planProgress/tokenUsage/toolCallCount.
      makeSummary({
        key: "child-failed",
        subagentId: "sub-failed",
        threadId: "t-wave2a",
        childThreadId: "child-failed",
        waveId: "run-1:wave-1",
        title: "Failed Agent",
        status: "failed",
        phase: "failed",
        effort: "high",
        toolCallCount: 19,
        failureSummary: "Rate limit exceeded",
        failureClass: "usage_limit",
        planProgress: {
          completed: 1,
          total: 2,
          currentStep: null,
          steps: [
            { text: "Step A", status: "completed" },
            { text: "Step B", status: "failed" },
          ],
        },
        tokenUsage: { totalTokens: 8_500 },
        startedAtMs: T0_MS + 500,
        updatedAtMs: T0_MS + 3_200,
        completedAtMs: T0_MS + 3_200,
      }),
      // S3: terminal done with stale activeToolName/currentActivityLabel must only surface resultPreview.
      makeSummary({
        key: "child-done",
        subagentId: "sub-done",
        threadId: "t-wave2a",
        childThreadId: "child-done",
        waveId: "run-1:wave-1",
        title: "Completed Agent",
        status: "completed",
        phase: "completed",
        activeToolName: "command_execution",
        currentActivityLabel: "Bash · pnpm test",
        resultPreview: "Implemented all selectors cleanly.",
        startedAtMs: T0_MS + 600,
        updatedAtMs: T0_MS + 10_600,
        completedAtMs: T0_MS + 10_600,
      }),
    ];

    const agents = selectFleetAgentsForThread({
      threadId: "t-wave2a",
      telemetryByKey,
      summaries,
      projection: null,
    });

    const parentQ = agents.find((a) => a.key === "child-parent-q")!;
    expect(parentQ.operatorPendingActionCount).toBe(0);
    expect(parentQ.operatorPendingActions).toEqual([]);
    expect(parentQ.effort).toBe("xhigh");
    expect(parentQ.toolCount).toBe(27);
    expect(parentQ.planProgress?.steps).toHaveLength(4);
    expect(describeAgentStatus(parentQ)).toMatchObject({
      kind: "asked_parent",
      tone: "working",
      needsOperatorAttention: false,
      detail: "Should we rename the branch?",
    });
    expect(resolveFirstOperatorPendingRequestId(parentQ)).toBeNull();

    const opQ = agents.find((a) => a.key === "child-op-q")!;
    expect(opQ.operatorPendingActionCount).toBe(1);
    expect(describeAgentStatus(opQ)).toMatchObject({
      kind: "needs_you",
      tone: "input",
      label: "Needs input",
      needsOperatorAttention: true,
    });
    expect(resolveFirstOperatorPendingRequestId(opQ)).toBe("req-op-q");

    const toolRunner = agents.find((a) => a.key === "child-tool")!;
    const toolDesc = describeAgentStatus(toolRunner);
    expect(toolDesc.kind).toBe("tool");
    expect(toolDesc.detail).toBe("pnpm test");
    expect(toolDesc.detail).not.toContain("command_execution");

    const rawToolRunner = agents.find((a) => a.key === "child-raw-tool")!;
    const rawToolDesc = describeAgentStatus(rawToolRunner);
    expect(rawToolDesc.kind).toBe("tool");
    expect(rawToolDesc.detail).toBe("Editing file");

    const cancelled = agents.find((a) => a.key === "child-cancelled")!;
    expect(cancelled.isStopped).toBe(true);
    expect(cancelled.isFailed).toBe(false);
    expect(describeAgentStatus(cancelled)).toMatchObject({
      kind: "stopped",
      tone: "muted",
      label: "Stopped",
      isTerminal: true,
      isActive: false,
    });

    const interrupted = agents.find((a) => a.key === "child-interrupted")!;
    expect(interrupted.isStopped).toBe(true);
    expect(interrupted.isFailed).toBe(false);
    expect(describeAgentStatus(interrupted)).toMatchObject({
      kind: "interrupted",
      tone: "muted",
      label: "Interrupted",
      isTerminal: true,
    });

    const failed = agents.find((a) => a.key === "child-failed")!;
    expect(failed.isFailed).toBe(true);
    expect(failed.isStopped).toBe(false);
    expect(failed.toolCount).toBe(19);
    expect(failed.effort).toBe("high");
    expect(failed.tokenUsage?.totalTokens).toBe(8_500);
    expect(failed.planProgress?.steps?.[1]?.status).toBe("failed");
    const failedShell = {
      usageLimitResetAt: "2026-11-27T14:30:00.000Z",
    } as unknown as WireOrchestrationV2ThreadShell;
    expect(describeAgentStatus(failed, failedShell)).toMatchObject({
      kind: "failed",
      tone: "failed",
      label: "Failed",
      detail: "Rate limit exceeded · resets 14:30 UTC",
    });

    const done = agents.find((a) => a.key === "child-done")!;
    expect(describeAgentStatus(done)).toMatchObject({
      kind: "done",
      tone: "success",
      label: "Done",
      detail: "Implemented all selectors cleanly.",
    });

    // Waiting on child agents via childShell.
    const waitingShell = {
      blockedOnThreadWait: true,
      activeSubagentCount: 3,
      pendingRuntimeRequest: null,
    } as unknown as WireOrchestrationV2ThreadShell;
    expect(describeAgentStatus(toolRunner, waitingShell)).toMatchObject({
      kind: "waiting_children",
      label: "Waiting on 3 agents",
      tone: "working",
    });

    // Wave grouping: needsYouCount excludes parent-only, stoppedCount separates cancelled/interrupted from failedCount.
    const allWaves = groupFleetAgentsByWave(agents, "all");
    expect(allWaves[0]).toMatchObject({
      totalCount: 8,
      activeCount: 4,
      completedCount: 1,
      failedCount: 1,
      stoppedCount: 2,
      needsYouCount: 1,
    });
    expect(groupFleetAgentsByWave(agents, "failed")[0]?.agents.map((a) => a.key)).toEqual([
      "child-failed",
    ]);
    expect(groupFleetAgentsByWave(agents, "attention")[0]?.agents.map((a) => a.key)).toEqual([
      "child-op-q",
      "child-failed",
    ]);

    // Fleet summary counts.
    expect(
      resolveCompareCandidateKeys(agents, ["unknown", agents[0]!.key, agents[1]!.key]),
    ).toEqual([agents[0]!.key, agents[1]!.key]);
    expect(summarizeFleet(agents)).toEqual({
      total: 8,
      running: 3,
      queued: 0,
      needsYou: 1,
      failed: 1,
      stopped: 2,
      done: 1,
      worstTone: "needs_you",
    });

    // Compact model/effort formatting.
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "xhigh", true)).toBe(
      "opus-5.5 · xhigh",
    );
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "xhigh", false)).toBe(
      "claude-opus-5-5-20250929 · xhigh",
    );

    // Working-set edit/write collision detection across active agents.
    const collisions = detectWorkingSetCollisions(agents);
    expect(collisions.get("child-parent-q")).toEqual([
      { path: "src/state/store.ts", peerTitles: ["Peer Editor"] },
    ]);
    expect(collisions.get("child-tool")).toEqual([
      { path: "src/state/store.ts", peerTitles: ["Worker Asking Parent"] },
    ]);
    expect(collisions.has("child-done")).toBe(false);

    // Descriptive wave display label derivation from folded delegate_task inputs.
    const foldedLaunchTools: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem> = [
      {
        type: "dynamic_tool",
        id: "dt-1",
        threadId: "t-wave2a",
        runId: "run-1",
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "delegate_task",
        toolName: "delegate_task",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        input: { title: "Security Audit — Auth", role: "review" },
        output: undefined,
      },
      {
        type: "dynamic_tool",
        id: "dt-2",
        threadId: "t-wave2a",
        runId: "run-1",
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "delegate_task",
        toolName: "delegate_task",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        input: { title: "Security Audit — Billing", role: "review" },
        output: undefined,
      },
    ];
    expect(deriveWaveDisplayLabel(allWaves[0]!, foldedLaunchTools)).toBe("Security Audit");

    // Non-review compare digest omits Blockers | Majors | Minors and emits concise excerpts (<= 400 chars).
    const longBody = "Summary paragraph explaining the migration plan. ".repeat(15);
    const nonReviewDigest = buildCouncilCompareDigest([
      {
        entry: done,
        verdict: parseCouncilVerdict(longBody),
        markdown: longBody,
      },
      {
        entry: failed,
        verdict: parseCouncilVerdict("Timed out while running tests."),
        markdown: "Timed out while running tests.",
      },
    ]);
    expect(nonReviewDigest).toContain("| Seat | Provider / Model | Status | Duration |");
    expect(nonReviewDigest).not.toContain("| Blockers |");
    expect(nonReviewDigest).toContain("| Completed Agent | Codex · gpt-6.1-sol | Done | 10s |");
    expect(nonReviewDigest).toContain(
      "| Failed Agent | Codex · gpt-6.1-sol · (high) | Failed | 2s |",
    );
    expect(nonReviewDigest).toContain("### Completed Agent\n");
    const completedExcerpt = nonReviewDigest.split("### Completed Agent\n")[1]!.split("\n\n")[0]!;
    expect(completedExcerpt.length).toBeLessThanOrEqual(400);
  });

  it("localizes known effort levels in formatCompactModelEffort in Serbian while keeping models, custom labels, missing values, and English unchanged", async () => {
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "xhigh", true)).toBe(
      "opus-5.5 · xhigh",
    );
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "Extra High", false)).toBe(
      "claude-opus-5-5-20250929 · Extra High",
    );
    expect(formatCompactModelEffort("gpt-6.2-astra", "persistent", true)).toBe(
      "gpt-6.2-astra · persistent",
    );
    expect(formatCompactModelEffort("gpt-6.2-astra", "Vendor Turbo", true)).toBe(
      "gpt-6.2-astra · Vendor Turbo",
    );
    expect(formatCompactModelEffort(null, "persistent", true)).toBe("persistent");
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", null, true)).toBe("opus-5.5");
    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "   ", true)).toBe("opus-5.5");
    expect(formatCompactModelEffort(null, null, true)).toBeNull();
    expect(formatCompactModelEffort(undefined, "   ", false)).toBeNull();

    try {
      await setLanguage("sr-Cyrl");
      expect(formatCompactModelEffort("claude-opus-5-5-20250929", "xhigh", true)).toBe(
        "opus-5.5 · Врло високо",
      );
      expect(formatCompactModelEffort("claude-opus-5-5-20250929", "Extra High", false)).toBe(
        "claude-opus-5-5-20250929 · Врло високо",
      );
      expect(formatCompactModelEffort("gpt-6.2-astra", "persistent", true)).toBe(
        "gpt-6.2-astra · Истрајно",
      );
      expect(formatCompactModelEffort("gpt-6.2-astra", "Persistent", true)).toBe(
        "gpt-6.2-astra · Истрајно",
      );
      expect(formatCompactModelEffort(null, "persistent", true)).toBe("Истрајно");
      expect(formatCompactModelEffort("gpt-6.2-astra", "Vendor Turbo", true)).toBe(
        "gpt-6.2-astra · Vendor Turbo",
      );
      expect(formatCompactModelEffort("claude-opus-5-5-20250929", "Ultrathink", true)).toBe(
        "opus-5.5 · Ultrathink",
      );
      expect(formatCompactModelEffort("claude-opus-5-5-20250929", null, true)).toBe("opus-5.5");
      expect(formatCompactModelEffort("claude-opus-5-5-20250929", "   ", true)).toBe("opus-5.5");
      expect(formatCompactModelEffort(null, null, true)).toBeNull();
      expect(formatCompactModelEffort("", "   ", false)).toBeNull();
    } finally {
      await setLanguage("en");
    }

    expect(formatCompactModelEffort("claude-opus-5-5-20250929", "xhigh", true)).toBe(
      "opus-5.5 · xhigh",
    );
    expect(formatCompactModelEffort("gpt-6.2-astra", "persistent", true)).toBe(
      "gpt-6.2-astra · persistent",
    );
  });

  it("includes W3 shell pendingOperatorActions in attention filter, wave needsYouCount, and countFleetAttentionAgents", () => {
    const agents = selectFleetAgentsForThread({
      threadId: "t-w3-attn",
      telemetryByKey: {
        "child-shell-op": makeTelemetry({
          key: "child-shell-op",
          subagentId: "sub-shell-op",
          owningThreadId: "t-w3-attn",
          childThreadId: "child-shell-op",
          phase: "thinking",
          title: "Shell Pending Agent",
          pendingActions: [],
        }),
        "child-parent-only": makeTelemetry({
          key: "child-parent-only",
          subagentId: "sub-parent-only",
          owningThreadId: "t-w3-attn",
          childThreadId: "child-parent-only",
          phase: "awaiting_approval",
          title: "Parent Only Agent",
          pendingActions: [
            {
              kind: "question",
              targetThreadId: "child-parent-only",
              requestId: "req-parent",
              audience: "parent",
              summary: "Ask coordinator",
              awaitingSinceMs: T0_MS + 1_000,
            },
          ],
        }),
        "child-failed-w3": makeTelemetry({
          key: "child-failed-w3",
          subagentId: "sub-failed-w3",
          owningThreadId: "t-w3-attn",
          childThreadId: "child-failed-w3",
          phase: "failed",
          title: "Failed Worker",
        }),
      },
      summaries: [],
      projection: null,
    });

    const threadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "child-shell-op": {
        id: "child-shell-op",
        pendingRuntimeRequest: null,
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          {
            id: "secret-1",
            kind: "secret",
            summary: "Provide API key",
            createdAt: T0,
          },
        ],
      } as unknown as WireOrchestrationV2ThreadShell,
      "child-parent-only": {
        id: "child-parent-only",
        pendingRuntimeRequest: {
          id: "req-parent",
          kind: "user_input",
          createdAt: T0,
        },
        pendingOperatorActionCount: 0,
        pendingOperatorActions: [],
      } as unknown as WireOrchestrationV2ThreadShell,
    };

    const shellOpAgent = agents.find((a) => a.key === "child-shell-op")!;
    const parentOnlyAgent = agents.find((a) => a.key === "child-parent-only")!;

    // Without threadsById, telemetry alone has 0 pending actions for child-shell-op.
    expect(countAgentOperatorPendingActions(shellOpAgent)).toBe(0);
    expect(doesFleetAgentNeedAttention(shellOpAgent)).toBe(false);
    expect(countFleetAttentionAgents(agents)).toBe(1);
    expect(groupFleetAgentsByWave(agents, "attention")[0]?.agents.map((a) => a.key)).toEqual([
      "child-failed-w3",
    ]);

    // With threadsById, W3 shell pendingOperatorActions matches describeAgentStatus parity.
    expect(countAgentOperatorPendingActions(shellOpAgent, threadsById["child-shell-op"])).toBe(1);
    expect(doesFleetAgentNeedAttention(shellOpAgent, threadsById["child-shell-op"])).toBe(true);
    expect(doesFleetAgentNeedAttention(parentOnlyAgent, threadsById["child-parent-only"])).toBe(
      false,
    );
    expect(countFleetAttentionAgents(agents, threadsById)).toBe(2);

    const allWithShell = groupFleetAgentsByWave(agents, "all", threadsById);
    expect(allWithShell[0]?.needsYouCount).toBe(1);

    const attentionWithShell = groupFleetAgentsByWave(agents, "attention", threadsById);
    expect(attentionWithShell[0]?.agents.map((a) => a.key)).toEqual([
      "child-failed-w3",
      "child-shell-op",
    ]);
  });

  it("shares the shell audience rule and asks the parent list only when a shell has no counts", () => {
    const shell = (kind: "command" | "user_input", count?: number, userOnly?: true) =>
      ({
        pendingRuntimeRequest: { id: "req", kind, createdAt: T0, ...(userOnly && { userOnly }) },
        ...(count === undefined ? {} : { pendingOperatorActionCount: count }),
      }) as unknown as WireOrchestrationV2ThreadShell;

    // The parent answers questions, never approvals, so a zero count hides only the question.
    for (const [child, expected] of [
      [shell("user_input", 0), false],
      [shell("command", 0), true],
      [shell("user_input", 1), true],
    ] as const) {
      expect(isRuntimeRequestOperatorTargeted(child)).toBe(expected);
      expect(isShellRuntimeRequestOperatorTargeted(child, 1)).toBe(expected);
    }
    expect(isShellRuntimeRequestOperatorTargeted(shell("command"), 1)).toBe(false);
    expect(isShellRuntimeRequestOperatorTargeted(shell("command"), 0)).toBe(true);
    expect(isShellRuntimeRequestOperatorTargeted(shell("command", undefined, true), 1)).toBe(true);
  });

  it("handles truncated pendingOperatorActions (>8) without capping needsYouCount and supports includeCompleted in detectWorkingSetCollisions", () => {
    const truncatedActions = Array.from({ length: 8 }, (_, idx) => ({
      id: `act-${idx + 1}`,
      kind: "secret" as const,
      summary: `Secret ${idx + 1}`,
      createdAt: T0,
    }));
    const agents = selectFleetAgentsForThread({
      threadId: "t-trunc",
      telemetryByKey: {
        "child-many": makeTelemetry({
          key: "child-many",
          subagentId: "sub-many",
          owningThreadId: "t-trunc",
          childThreadId: "child-many",
          phase: "thinking",
          title: "Busy Child",
          pendingActions: [],
          workingSet: [{ path: "src/a.ts", op: "edit", at: T0_MS + 1_000, source: "push" }],
        }),
        "child-done-1": makeTelemetry({
          key: "child-done-1",
          subagentId: "sub-done-1",
          owningThreadId: "t-trunc",
          childThreadId: "child-done-1",
          phase: "completed",
          title: "Completed One",
          workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS + 1_000, source: "push" }],
          completedAtMs: T0_MS + 2_000,
        }),
        "child-done-2": makeTelemetry({
          key: "child-done-2",
          subagentId: "sub-done-2",
          owningThreadId: "t-trunc",
          childThreadId: "child-done-2",
          phase: "completed",
          title: "Completed Two",
          workingSet: [{ path: "./src/shared.ts", op: "write", at: T0_MS + 1_500, source: "push" }],
          completedAtMs: T0_MS + 3_000,
        }),
      },
      summaries: [],
      projection: null,
    });

    const threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>> = {
      "child-many": {
        id: "child-many",
        pendingRuntimeRequest: {
          id: "req-cmd-9",
          kind: "command",
          createdAt: T0,
        },
        pendingOperatorActionCount: 10,
        pendingOperatorActions: truncatedActions,
      } as unknown as WireOrchestrationV2ThreadShell,
    };

    const busyAgent = agents.find((a) => a.key === "child-many")!;
    expect(countAgentOperatorPendingActions(busyAgent, threadsById["child-many"])).toBe(10);
    expect(groupFleetAgentsByWave(agents, "all", threadsById)[0]?.needsYouCount).toBe(10);
    expect(describeAgentStatus(busyAgent, threadsById["child-many"])).toMatchObject({
      kind: "needs_you",
      label: "Needs approval",
      needsOperatorAttention: true,
    });

    // Default detectWorkingSetCollisions stays active-only; includeCompleted surfaces completed-seat overlaps.
    expect(detectWorkingSetCollisions(agents).size).toBe(0);
    const completedCollisions = detectWorkingSetCollisions(agents, { includeCompleted: true });
    expect(completedCollisions.get("child-done-1")).toEqual([
      { path: "src/shared.ts", peerTitles: ["Completed Two"] },
    ]);
    expect(completedCollisions.get("child-done-2")).toEqual([
      { path: "src/shared.ts", peerTitles: ["Completed One"] },
    ]);
  });
});

it("keeps durable waves distinct from burst grouping and orders their seats on reconnect", () => {
  const root = "wave-root";
  const summaries = [
    makeSummary({
      key: "a-1",
      subagentId: "a-1",
      threadId: root,
      waveId: "wave:a",
      rosterName: "Review",
      seatIndex: 1,
      status: "waiting",
      phase: "awaiting_approval",
      completedAtMs: null,
    }),
    makeSummary({
      key: "a-0",
      subagentId: "a-0",
      threadId: root,
      waveId: "wave:a",
      rosterName: "Review",
      seatIndex: 0,
    }),
    makeSummary({
      key: "b-0",
      subagentId: "b-0",
      threadId: root,
      waveId: "wave:b",
      rosterName: "Review",
      seatIndex: 0,
    }),
    makeSummary({ key: "native", subagentId: "native", threadId: root, waveId: "run-1:wave-1" }),
  ];
  const telemetryByKey = {
    "a-1": makeTelemetry({
      key: "a-1",
      subagentId: "a-1",
      owningThreadId: root,
      waveId: "run-1:wave-1",
      phase: "awaiting_approval",
      updatedAtMs: T0_MS + 6_000,
      pendingActions: [
        {
          kind: "question",
          targetThreadId: "a-1",
          requestId: "question:wave",
          audience: "operator",
          summary: "Choose a test target",
          awaitingSinceMs: T0_MS,
        },
      ],
    }),
  };
  const agents = selectFleetAgentsForThread({
    threadId: root,
    telemetryByKey,
    summaries,
    projection: makeFleetProjection(root, []),
  });
  const waves = groupFleetAgentsByWave(agents, "all");
  expect(waves.map(({ waveId }) => waveId).sort()).toEqual(["run-1:wave-1", "wave:a", "wave:b"]);
  const review = waves.find(({ waveId }) => waveId === "wave:a");
  expect(review?.label).toBe("Review");
  expect(review?.rosterName).toBe("Review");
  expect(review?.agents.map(({ seatIndex }) => seatIndex)).toEqual([0, 1]);
  expect(review?.needsYouCount).toBe(1);
  expect(waves.find(({ waveId }) => waveId === "run-1:wave-1")).not.toHaveProperty("rosterName");
});

it("derives the wave topic beside a roster name and falls back to the roster name", () => {
  const launch = (id: string, title: string) =>
    ({
      type: "dynamic_tool",
      id,
      toolName: "delegate_task",
      status: "completed",
      input: { title, role: "review" },
    }) as unknown as WireOrchestrationV2DynamicToolTurnItem;
  const rosterWave = {
    label: "Review Council",
    rosterName: "Review Council",
    waveNumber: 2,
    agents: [],
  };
  expect(
    deriveWaveDisplayLabel(rosterWave, [
      launch("dt-a", "Security Audit: Auth"),
      launch("dt-b", "Security Audit: Billing"),
    ]),
  ).toBe("Security Audit");
  expect(deriveWaveDisplayLabel(rosterWave)).toBe("Review Council");
  expect(
    deriveWaveDisplayLabel({ label: "Custom topic", waveNumber: 1, agents: [] }, [
      launch("dt-c", "Security Audit: Auth"),
    ]),
  ).toBe("Custom topic");
});

it("propagates execution_timeout metadata and formats Timed out status across paused and cancelled agents", () => {
  const root = "thread-timeout";
  const projection = makeFleetProjection(root, [
    {
      id: "sub-timed-cancelled",
      threadId: root,
      runId: "run-1",
      parentNodeId: "node-1",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: "child-timed-cancelled",
      nativeTaskRef: null,
      prompt: "Long run",
      title: "Timed out task",
      model: "gpt-6.2-astra",
      status: "cancelled",
      cancellationReason: "execution_timeout",
      executionTimeoutMs: 1_200_000,
      result: "Timed out",
      startedAt: T0,
      completedAt: "2026-11-27T10:20:00.000Z",
      updatedAt: "2026-11-27T10:20:00.000Z",
    },
    {
      id: "sub-stopped",
      threadId: root,
      runId: "run-1",
      parentNodeId: "node-1",
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: "child-stopped",
      nativeTaskRef: null,
      prompt: "Stopped run",
      title: "Stopped task",
      model: "gpt-6.2-astra",
      status: "cancelled",
      result: "Cancelled",
      startedAt: T0,
      completedAt: "2026-11-27T10:05:00.000Z",
      updatedAt: "2026-11-27T10:05:00.000Z",
    },
  ]);

  const summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [
    makeSummary({
      key: "child-timed-summary",
      subagentId: "sub-timed-summary",
      threadId: root,
      childThreadId: "child-timed-summary",
      title: "Summary timed out",
      status: "cancelled",
      phase: "interrupted",
      cancellationReason: "execution_timeout",
    }),
  ];

  const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
    "child-timed-paused": makeTelemetry({
      key: "child-timed-paused",
      subagentId: "sub-timed-paused",
      owningThreadId: root,
      childThreadId: "child-timed-paused",
      title: "Paused on timeout",
      phase: "interrupted",
      completedAtMs: null,
      workState: "paused",
      executionTimeoutMs: 1_200_000,
      pause: {
        sourceRunId: "child-run-1",
        reason: "execution_timeout",
        partialSummary: "Halfway through",
        requiredNativeSessionId: "native-1",
        canContinueInSession: true,
        remainingContinuations: 3,
      },
    }),
  };

  const agents = selectFleetAgentsForThread({
    threadId: root,
    telemetryByKey,
    summaries,
    projection,
  });

  const timedCancelled = agents.find((agent) => agent.key === "child-timed-cancelled")!;
  expect(timedCancelled.cancellationReason).toBe("execution_timeout");
  expect(timedCancelled.executionTimeoutMs).toBe(1_200_000);
  expect(describeAgentStatus(timedCancelled)).toMatchObject({
    kind: "stopped",
    label: "Timed out",
    detail: "Timed out (20m)",
  });

  const timedSummary = agents.find((agent) => agent.key === "child-timed-summary")!;
  expect(timedSummary.cancellationReason).toBe("execution_timeout");
  expect(timedSummary.executionTimeoutMs).toBeUndefined();
  expect(describeAgentStatus(timedSummary)).toMatchObject({
    kind: "stopped",
    label: "Timed out",
    detail: null,
  });

  const manualStopped = agents.find((agent) => agent.key === "child-stopped")!;
  expect(manualStopped.cancellationReason).toBeUndefined();
  expect(describeAgentStatus(manualStopped)).toMatchObject({
    kind: "stopped",
    label: "Stopped",
    detail: null,
  });

  const timedPaused = agents.find((agent) => agent.key === "child-timed-paused")!;
  expect(timedPaused.executionTimeoutMs).toBe(1_200_000);
  expect(describeAgentStatus(timedPaused)).toMatchObject({
    kind: "paused",
    label: "Paused",
    detail: "Timed out (20m)",
  });
  expect(formatPausedReason(timedPaused.pause!, 1_200_000)).toBe("Timed out (20m)");
  expect(formatPausedReason(timedPaused.pause!)).toBe("Timed out");
  expect(formatPausedReason({ ...timedPaused.pause!, reason: "turn_limit" }, 1_200_000)).toBe(
    "Turn limit reached",
  );

  const digest = buildCouncilCompareDigest([
    { entry: timedCancelled, verdict: parseCouncilVerdict(""), markdown: "" },
    { entry: manualStopped, verdict: parseCouncilVerdict(""), markdown: "" },
  ]);
  expect(digest).toContain("| Timed out task | Codex · gpt-6.2-astra | Timed out |");
  expect(digest).toContain("| Stopped task | Codex · gpt-6.2-astra | Stopped |");

  // A newer projection without cancellationReason must not resurrect a stale summary timeout.
  const reconciled = selectFleetAgentsForThread({
    threadId: root,
    telemetryByKey: {},
    summaries: [
      makeSummary({
        key: "child-reconciled",
        subagentId: "sub-reconciled",
        threadId: root,
        childThreadId: "child-reconciled",
        title: "Reconciled task",
        status: "cancelled",
        phase: "interrupted",
        cancellationReason: "execution_timeout",
        updatedAtMs: T0_MS + 5_000,
      }),
    ],
    projection: makeFleetProjection(root, [
      {
        id: "sub-reconciled",
        threadId: root,
        runId: "run-1",
        parentNodeId: "node-1",
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: "child-reconciled",
        nativeTaskRef: null,
        prompt: "Reconciled run",
        title: "Reconciled task",
        model: "gpt-6.2-astra",
        status: "interrupted",
        result: "Explicitly cancelled",
        startedAt: T0,
        completedAt: "2026-11-27T10:00:10.000Z",
        updatedAt: "2026-11-27T10:00:10.000Z",
      },
    ]),
  });
  const reconciledAgent = reconciled.find((agent) => agent.key === "child-reconciled")!;
  expect(reconciledAgent.cancellationReason).toBeUndefined();
  expect(describeAgentStatus(reconciledAgent)).toMatchObject({
    kind: "interrupted",
    label: "Interrupted",
    detail: null,
  });

  // Older interrupted timeout telemetry must not override a newer running durable summary.
  const resumedOverStaleTelemetry = selectFleetAgentsForThread({
    threadId: root,
    telemetryByKey: {
      "child-resumed": makeTelemetry({
        key: "child-resumed",
        subagentId: "sub-resumed",
        owningThreadId: root,
        childThreadId: "child-resumed",
        title: "Resumed task",
        phase: "interrupted",
        cancellationReason: "execution_timeout",
        executionTimeoutMs: 1_200_000,
        updatedAtMs: T0_MS + 5_000,
        completedAtMs: T0_MS + 5_000,
      }),
    },
    summaries: [
      makeSummary({
        key: "child-resumed",
        subagentId: "sub-resumed",
        threadId: root,
        childThreadId: "child-resumed",
        title: "Resumed task",
        status: "running",
        phase: "thinking",
        executionTimeoutMs: 1_200_000,
        updatedAtMs: T0_MS + 10_000,
        completedAtMs: null,
      }),
    ],
    projection: makeFleetProjection(root, []),
  });
  const resumedAgent = resumedOverStaleTelemetry.find((agent) => agent.key === "child-resumed")!;
  expect(resumedAgent.status).toBe("running");
  expect(resumedAgent.isActive).toBe(true);
  expect(resumedAgent.cancellationReason).toBeUndefined();
  expect(describeAgentStatus(resumedAgent)).toMatchObject({
    kind: "thinking",
    isActive: true,
  });
});

it("treats finished provider_native idle subagents as done across projection, stale telemetry, summaries, and turn items while keeping app_owned held idle active", () => {
  const root = "thread-root-native-idle";
  const completedAtIso = new Date(T0_MS + 65_000).toISOString();

  const agents = selectFleetAgentsForThread({
    threadId: root,
    telemetryByKey: {
      "child-stale-telemetry": makeTelemetry({
        key: "child-stale-telemetry",
        subagentId: "sub-stale-telemetry",
        owningThreadId: root,
        childThreadId: "child-stale-telemetry",
        waveId: "run-1:wave-1",
        origin: "provider_native",
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        model: "gemini-4-hydrogen",
        effort: "high",
        title: "Portrait Gen Codex Astra B",
        phase: "tool_running",
        activeToolName: "generate_image",
        currentActivityLabel: "generate_image",
        updatedAtMs: T0_MS + 30_000,
        completedAtMs: null,
      }),
    },
    summaries: [
      makeSummary({
        key: "child-summary-idle",
        subagentId: "sub-summary-idle",
        threadId: root,
        childThreadId: "child-summary-idle",
        waveId: "run-1:wave-1",
        origin: "provider_native",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        model: "gemini-4-hydrogen",
        effort: "high",
        title: "Portrait Gen Claude Opus B",
        status: "idle",
        phase: "starting",
        resultPreview: "Generated portrait and sent path to parent.",
        updatedAtMs: T0_MS + 65_000,
        completedAtMs: T0_MS + 65_000,
      }),
    ],
    projection: makeFleetProjection(
      root,
      [
        makeSubagentRecord({
          id: "sub-proj-idle",
          threadId: root,
          runId: "run-1",
          origin: "provider_native",
          driver: "antigravity",
          providerInstanceId: "antigravity",
          childThreadId: "child-proj-idle",
          title: "Portrait Gen Zai Flash",
          model: "gemini-4-hydrogen",
          status: "idle",
          result: "Generated and sent the portrait path to the parent agent.",
          completedAt: completedAtIso,
          updatedAt: completedAtIso,
        }),
        makeSubagentRecord({
          id: "sub-stale-telemetry",
          threadId: root,
          runId: "run-1",
          origin: "provider_native",
          driver: "antigravity",
          providerInstanceId: "antigravity",
          childThreadId: "child-stale-telemetry",
          title: "Portrait Gen Codex Astra B",
          model: "gemini-4-hydrogen",
          status: "idle",
          result: "Image generated and saved path sent to the parent agent.",
          completedAt: completedAtIso,
          updatedAt: completedAtIso,
        }),
        makeSubagentRecord({
          id: "sub-app-held-idle",
          threadId: root,
          runId: "run-1",
          origin: "app_owned",
          childThreadId: "child-app-held-idle",
          title: "Held app follow-up",
          status: "idle",
          result: null,
          completedAt: null,
          updatedAt: completedAtIso,
        }),
      ],
      [
        {
          id: "item-turn-only-idle",
          threadId: root,
          runId: "run-1",
          nodeId: "sub-turn-only-idle",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "idle",
          title: "Portrait Gen Claude Haiku",
          startedAt: T0,
          completedAt: completedAtIso,
          updatedAt: completedAtIso,
          type: "subagent",
          subagentId: "sub-turn-only-idle",
          origin: "provider_native",
          driver: "antigravity",
          providerInstanceId: "antigravity",
          childThreadId: "child-turn-only-idle",
          prompt: "Generate portrait.",
          result: "Generated portrait.",
        },
      ],
    ),
  });

  for (const key of [
    "child-proj-idle",
    "child-stale-telemetry",
    "child-summary-idle",
    "child-turn-only-idle",
  ]) {
    const agent = agents.find((entry) => entry.key === key)!;
    expect(agent).toBeDefined();
    expect(agent.status).toBe("idle");
    expect(agent.phase).toBe("completed");
    expect(agent.isActive).toBe(false);
    expect(describeAgentStatus(agent)).toMatchObject({
      kind: "done",
      isActive: false,
      isTerminal: true,
    });
  }

  const heldApp = agents.find((entry) => entry.key === "child-app-held-idle")!;
  expect(heldApp.status).toBe("idle");
  expect(heldApp.phase).toBe("starting");
  expect(heldApp.isActive).toBe(true);

  const waves = groupFleetAgentsByWave(agents);
  expect(waves).toHaveLength(1);
  expect(waves[0]?.completedCount).toBe(4);
  expect(waves[0]?.activeCount).toBe(1);
  expect(summarizeFleet(agents)).toMatchObject({ done: 4, running: 1, total: 5 });
});

it("resolveCompareCandidateKeys defaults to the latest review wave instead of mixing unrelated helper waves when the newest wave has 1 seat", () => {
  const base: Omit<
    FleetAgentEntry,
    | "key"
    | "subagentId"
    | "waveId"
    | "waveOrder"
    | "seatIndex"
    | "title"
    | "role"
    | "startedAtMs"
    | "updatedAtMs"
    | "completedAtMs"
  > = {
    owningThreadId: "thread-mixed",
    childThreadId: null,
    origin: "app_owned",
    providerDriver: "antigravity",
    providerInstanceId: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    status: "completed",
    phase: "completed",
    isActive: false,
    isFailed: false,
    isStopped: false,
    isPaused: false,
    pause: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    toolCount: 0,
    pendingActions: [],
    pendingActionCount: 0,
    operatorPendingActions: [],
    operatorPendingActionCount: 0,
    failureSummary: null,
    failureClass: null,
    promptPreview: "",
    resultPreview: null,
    fullResult: null,
    turnItemId: null,
    turnItemSettled: true,
    runId: "run-1",
    nativeSessionId: null,
  };
  const helperAgents: FleetAgentEntry[] = [1, 2, 3, 4].map((index) => ({
    ...base,
    key: `helper-${index}`,
    subagentId: `helper-${index}`,
    waveId: "wave-r1-helpers",
    waveOrder: 1,
    seatIndex: index,
    title: `UI Preview Generator ${index}`,
    role: "general",
    startedAtMs: 1_000 + index,
    updatedAtMs: 1_500 + index,
    completedAtMs: 1_500 + index,
  }));
  const reviewAgents: FleetAgentEntry[] = [0, 1, 2].map((index) => ({
    ...base,
    key: `review-${index}`,
    subagentId: `review-${index}`,
    waveId: "wave-r2-review",
    waveOrder: 2,
    seatIndex: index,
    title: `UX Review Seat ${index}`,
    role: "review",
    startedAtMs: 2_000 + index,
    updatedAtMs: 2_500 + index,
    completedAtMs: 2_500 + index,
  }));
  const singleFollowUp: FleetAgentEntry = {
    ...base,
    key: "followup-0",
    subagentId: "followup-0",
    waveId: "wave-r3-single",
    waveOrder: 3,
    seatIndex: 0,
    title: "Single Follow-up",
    role: "review",
    startedAtMs: 3_000,
    updatedAtMs: 3_500,
    completedAtMs: 3_500,
  };

  expect(
    resolveCompareCandidateKeys([...helperAgents, ...reviewAgents, singleFollowUp], []),
  ).toEqual(["review-0", "review-1", "review-2"]);
});

it("maps awaitingAdmission seats to queued status and separates them from running counts", () => {
  const base = {
    owningThreadId: "thread-q",
    parentThreadId: "thread-q",
    origin: "app_owned" as const,
    waveId: "wave-q",
    role: "general",
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.3-astra",
    nativeSessionId: null,
    cwd: null,
    projectName: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: 1_000,
    completedAtMs: null,
  };
  const agents = selectFleetAgentsForThread({
    threadId: "thread-q",
    telemetryByKey: {
      "child-running": {
        ...base,
        key: "child-running",
        subagentId: "sub-running",
        childThreadId: "child-running",
        title: "Running",
        phase: "thinking",
        updatedAtMs: 2_000,
      },
      "child-queued": {
        ...base,
        key: "child-queued",
        subagentId: "sub-queued",
        childThreadId: "child-queued",
        title: "Queued",
        phase: "starting",
        awaitingAdmission: true,
        updatedAtMs: 2_000,
      },
      "child-admitted": {
        ...base,
        key: "child-admitted",
        subagentId: "sub-admitted",
        childThreadId: "child-admitted",
        title: "Admitted",
        phase: "starting",
        updatedAtMs: 3_000,
      },
    },
    summaries: [
      {
        key: "child-admitted",
        subagentId: "sub-admitted",
        threadId: "thread-q",
        runId: "run-1",
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: "child-admitted",
        waveId: "wave-q",
        role: "general",
        title: "Admitted",
        model: "gpt-6.3-astra",
        status: "running",
        phase: "starting",
        awaitingAdmission: true,
        promptPreview: "",
        resultPreview: null,
        activeToolName: null,
        currentActivityLabel: null,
        latestSnippet: null,
        planProgress: null,
        tokenUsage: null,
        pendingActionCount: 0,
        startedAtMs: 1_000,
        updatedAtMs: 2_000,
        completedAtMs: null,
      },
    ],
    projection: null,
  });

  const byKey = new Map(agents.map((agent) => [agent.key, agent]));
  expect(describeAgentStatus(byKey.get("child-queued")!)).toMatchObject({
    kind: "queued",
    tone: "muted",
    code: "QUEUED",
    isActive: true,
    isTerminal: false,
  });
  expect(byKey.get("child-admitted")?.awaitingAdmission).toBeUndefined();
  expect(describeAgentStatus(byKey.get("child-admitted")!)).toMatchObject({
    kind: "starting",
    code: "STARTING",
  });
  expect(summarizeFleet(agents)).toEqual({
    total: 3,
    running: 2,
    queued: 1,
    needsYou: 0,
    failed: 0,
    stopped: 0,
    done: 0,
    worstTone: "working",
  });
});

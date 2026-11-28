import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCouncilCompareDigest,
  buildDelegationWaveLookups,
  extractDelegatedTaskIds,
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  groupFleetAgentsByWave,
  isCapabilitiesLookupToolItem,
  isDelegationLaunchToolItem,
  matchDelegationToolToWave,
  parseCouncilVerdict,
  selectActiveChildProviderColors,
  selectFleetAgentsForThread,
} from "./fleetReducer.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);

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

function makeProjection(
  threadId: string,
  subagents: ReadonlyArray<WireOrchestrationV2Subagent>,
  turnItems: ReadonlyArray<WireOrchestrationV2SubagentTurnItem> = [],
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-1",
      title: `Thread ${threadId}`,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents,
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems,
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: turnItems.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt: T0,
  };
}

describe("fleetReducer", () => {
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

    const projection = makeProjection(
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
  });

  it("selects up to 8 active child provider color vars ordered by startedAtMs", () => {
    const entries: Record<string, WireSubagentTelemetryEntry> = {};
    const providers = [
      "codex",
      "claudeAgent",
      "antigravity",
      "glm",
      "codex",
      "claudeAgent",
      "antigravity",
      "glm",
      "codex",
    ];
    for (let i = 0; i < providers.length; i += 1) {
      entries[`child-${i}`] = makeTelemetry({
        key: `child-${i}`,
        subagentId: `sub-${i}`,
        owningThreadId: "root-1",
        childThreadId: `child-${i}`,
        providerDriver: providers[i]!,
        providerInstanceId: providers[i]!,
        phase: "tool_running",
        startedAtMs: T0_MS + (providers.length - i) * 1_000,
      });
    }
    // Completed child and root entry must be excluded.
    entries["done"] = makeTelemetry({
      key: "done",
      subagentId: "done",
      owningThreadId: "root-1",
      childThreadId: "done",
      phase: "completed",
      startedAtMs: T0_MS,
    });
    entries["root-1"] = makeTelemetry({
      key: "root-1",
      subagentId: "root-1",
      owningThreadId: "root-1",
      parentThreadId: null,
      origin: "root",
      phase: "thinking",
      startedAtMs: T0_MS - 1_000,
    });

    const colors = selectActiveChildProviderColors(entries, "root-1");
    expect(colors).toHaveLength(8);
    // Earliest startedAtMs is child-8 (codex), then child-7 (glm), child-6 (gemini), child-5 (claude)...
    expect(colors.slice(0, 4)).toEqual([
      "var(--provider-codex)",
      "var(--provider-glm)",
      "var(--provider-gemini)",
      "var(--provider-claude)",
    ]);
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
    const projectionOnly = makeProjection("thread-wave", [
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
    const mergeProjection = makeProjection(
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
      toolName: "mcp__t3-code__delegate_task",
      output: JSON.stringify({ taskId: "sub-claude-2" }),
    });
    const delegate3 = makeDynamicTool({
      id: "tool-del-3",
      toolName: "t3-code:delegate_task",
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

    // Failed, running, and pending delegate_task rows NEVER fold.
    for (const status of ["failed", "running", "pending", "interrupted", "waiting"] as const) {
      const nonCompleted = makeDynamicTool({
        id: `tool-del-${status}`,
        toolName: "hobotnica-direct.delegate_task",
        status,
        output: { taskId: "sub-claude-1" },
      });
      expect(matchDelegationToolToWave(nonCompleted, lookups)).toBeNull();
    }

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
});

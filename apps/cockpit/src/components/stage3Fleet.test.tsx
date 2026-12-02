import type {
  WireOrchestrationV2AssistantMessageTurnItem,
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2NativeChildWork,
  WireOrchestrationV2Run,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { getActiveElapsedTimerCount } from "../state/elapsedTimer.ts";
import {
  groupFleetAgentsByWave,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
} from "../state/fleetReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CouncilCompare, resolveCompareCandidateKeys } from "./CouncilCompare.tsx";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { LiveChildInspector } from "./LiveChildInspector.tsx";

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
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Repo",
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: "Reviewing changes",
    latestSnippet: "Inspecting diff",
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

function makeSubagentRecord(
  overrides: Partial<WireOrchestrationV2Subagent> & {
    readonly id: string;
    readonly threadId: string;
  },
): WireOrchestrationV2Subagent {
  return {
    runId: "run-2",
    parentNodeId: "node-root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    title: "Council Seat",
    model: "gpt-6.2-astra",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    status: "completed",
    prompt: "Review the patch",
    result: null,
    startedAt: T0,
    updatedAt: T0,
    completedAt: T0,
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
    runId: "run-2",
    origin: "app_owned",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: null,
    waveId: "run-2:wave-0",
    role: "reviewer",
    title: "Council Seat",
    model: "gpt-6.2-astra",
    status: "completed",
    phase: "completed",
    promptPreview: "Review the patch",
    resultPreview: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    pendingActionCount: 0,
    startedAtMs: T0_MS + 20_000,
    updatedAtMs: T0_MS + 30_000,
    completedAtMs: T0_MS + 30_000,
    ...overrides,
  };
}

function makeBaseProjection(
  threadId: string,
  overrides?: Partial<WireOrchestrationV2ThreadProjection>,
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-1",
      title: `Thread ${threadId}`,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: "/repo",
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
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
    ...overrides,
  };
}

function makeThreadShell(
  id: string,
  overrides?: Partial<WireOrchestrationV2ThreadShell>,
): WireOrchestrationV2ThreadShell {
  return {
    createdBy: "agent",
    creationSource: "mcp",
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: "/repo",
    lineage: {
      parentThreadId: "thread-1",
      relationshipToParent: "subagent",
      rootThreadId: "thread-1",
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeActiveRun(threadId: string, runId: string): WireOrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    status: "running",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    providerThreadId: null,
    userMessageId: "msg-1",
    rootNodeId: "node-1",
    activeAttemptId: "att-1",
    queuePosition: null,
    requestedAt: T0,
    startedAt: T0,
    completedAt: null,
    contextHandoffId: null,
  };
}

function setNativeTextareaValue(element: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((btn) =>
    (btn.textContent ?? "").trim().includes(text),
  );
}

async function flushMarkdownRender(): Promise<void> {
  await act(async () => {
    await loadWordsMarkdown();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("Stage 3 Track 3B fleet, inspector, compare, wave anchor, and timer components", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetClaudeVillePortraitCacheForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    useCockpitStore.getState().setShowClaudeVillePortraits(false);
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    Object.defineProperty(window, "innerWidth", {
      value: 1024,
      configurable: true,
      writable: true,
    });
    resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ElapsedTimer updates DOM textContent on 1s ticks with 0 extra React renders and cleans up on completion/unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    act(() => {
      root.render(
        <Profiler id="elapsed-timer-test" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} />
        </Profiler>,
      );
    });

    const span = container.querySelector("span");
    expect(span).not.toBeNull();
    expect(span?.className).toContain("tabular-nums");
    expect(span?.textContent).toBe("0s");
    expect(renderCount).toBe(1);
    expect(getActiveElapsedTimerCount()).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("1s");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("2s");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("3s");
    expect(renderCount).toBe(1);

    // Completing the timer deregisters it immediately and freezes the final duration.
    act(() => {
      root.render(
        <Profiler id="elapsed-timer-test" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={T0_MS + 65_000} />
        </Profiler>,
      );
    });
    expect(span?.textContent).toBe("1m 05s");
    expect(getActiveElapsedTimerCount()).toBe(0);

    // Re-mounting active then unmounting must also deregister cleanly.
    act(() => {
      root.render(<ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} />);
    });
    expect(getActiveElapsedTimerCount()).toBe(1);

    act(() => {
      root.unmount();
    });
    expect(getActiveElapsedTimerCount()).toBe(0);
    root = createRoot(container);
  });

  it("FleetRail renders reverse-chronological waves, filters Active/All/Failed, renders provider bars + glyphs + planProgress, triggers Review/CV/Stop, and shows partial-failure banner on Stop Wave", async () => {
    const focusInClaudeVille = vi.fn().mockResolvedValue({
      ok: true,
      status: "focused",
    });
    const stopSubagentWave = vi.fn().mockResolvedValue({
      stopped: ["sub-2a"],
      failed: [{ subagentId: "sub-2b", error: "RPC timeout" }],
    });
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const loadThreadSubagents = vi.fn().mockResolvedValue(undefined);

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetry({
        key: "child-1",
        subagentId: "sub-1",
        owningThreadId: "thread-1",
        childThreadId: "child-1",
        waveId: "run-1:wave-0",
        title: "Old Wave Failed Seat",
        providerDriver: "gemini",
        providerInstanceId: "antigravity",
        model: "gemini-3-pro",
        phase: "failed",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 5_000,
        completedAtMs: T0_MS + 5_000,
      }),
      "child-2a": makeTelemetry({
        key: "child-2a",
        subagentId: "sub-2a",
        owningThreadId: "thread-1",
        childThreadId: "child-2a",
        waveId: "run-2:wave-0",
        title: "Codex Implementer",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        phase: "tool_running",
        activeToolName: "bash",
        currentActivityLabel: "vp test run",
        planProgress: { completed: 2, total: 4, currentStep: "Verify types" },
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-2a",
            requestId: "req-1",
            audience: "operator",
            summary: "Run migration",
            awaitingSinceMs: T0_MS + 12_000,
          },
        ],
        startedAtMs: T0_MS + 10_000,
        updatedAtMs: T0_MS + 15_000,
      }),
      "sub-2b": makeTelemetry({
        key: "sub-2b",
        subagentId: "sub-2b",
        owningThreadId: "thread-1",
        childThreadId: null,
        origin: "provider_native",
        nativeSessionId: "native-sess-2b",
        waveId: "run-2:wave-0",
        title: "Claude Reviewer",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "opus-5.5",
        phase: "thinking",
        currentActivityLabel: "Auditing contracts",
        startedAtMs: T0_MS + 11_000,
        updatedAtMs: T0_MS + 16_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeBaseProjection("thread-1", {
          runs: [makeActiveRun("thread-1", "run-2")],
        }),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        "thread-1": {
          entries: [],
          nextCursor: "cursor-older-1",
          loading: false,
          loaded: true,
        },
      },
      focusInClaudeVille,
      stopSubagentWave,
      stopSubagent,
      loadThreadSubagents,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-1" />);
    });

    // Reverse-chronological waves: Wave 2 first (expanded), Wave 1 second (collapsed).
    const sections = Array.from(container.querySelectorAll("section[data-wave-id]"));
    expect(sections.map((el) => el.getAttribute("data-wave-id"))).toEqual([
      "run-2:wave-0",
      "run-1:wave-0",
    ]);
    expect(container.textContent).toContain("Wave 2");
    expect(container.textContent).toContain("Wave 1");
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).toContain("Claude Reviewer");
    // Wave 1 is collapsed by default.
    expect(container.textContent).not.toContain("Old Wave Failed Seat");

    // 3px provider bar + SVG provider icons (no raw geometric glyphs) + planProgress + Native origin pill.
    expect(container.querySelector('[data-provider-bar="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-bar="claude"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);
    expect(container.textContent).toContain("2/4");
    expect(container.textContent).toContain("Verify types");
    expect(container.textContent).toContain("Native");

    // Amber "Review" triggers targeted requestFocusNeedsYou with childKey + requestId.
    const beforeNonce = useCockpitStore.getState().focusNeedsYouNonce;
    const reviewButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewButton).toBeDefined();
    act(() => {
      reviewButton!.click();
    });
    expect(useCockpitStore.getState().focusNeedsYouNonce).toBe(beforeNonce + 1);
    expect(useCockpitStore.getState().focusNeedsYouTarget).toEqual({
      nonce: beforeNonce + 1,
      childKey: "child-2a",
      requestId: "req-1",
    });

    // Card action menu exposes spelled-out "Open in ClaudeVille" and shows inline "Focused" feedback.
    const claudeCard = container.querySelector('[data-fleet-agent-key="sub-2b"]')!;
    const menuTrigger = claudeCard.querySelector<HTMLButtonElement>(
      'button[aria-label="Card actions for Claude Reviewer"]',
    );
    expect(menuTrigger).not.toBeNull();
    act(() => {
      menuTrigger!.click();
    });
    const openCvItem = Array.from(
      claudeCard.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open in ClaudeVille"));
    expect(openCvItem).toBeDefined();
    await act(async () => {
      openCvItem!.click();
      await Promise.resolve();
    });
    expect(focusInClaudeVille).toHaveBeenCalledWith({
      threadId: "thread-1",
      subagentId: "sub-2b",
      nativeSessionId: "native-sess-2b",
      provider: "claudeAgent",
    });
    expect(claudeCard.textContent).toContain("Focused");

    // 1-click "Stop" calls unified stopSubagent.
    const codexCard = container.querySelector('[data-fleet-agent-key="child-2a"]')!;
    const stopCardButton = findButtonByText(codexCard, "Stop");
    expect(stopCardButton).toBeDefined();
    await act(async () => {
      stopCardButton!.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-2a",
      childThreadId: "child-2a",
      runId: "run-2",
    });

    // "Stop Wave" calls stopSubagentWave and renders dismissible partial-failure banner.
    const stopWaveButton = findButtonByText(container, "Stop Wave");
    expect(stopWaveButton).toBeDefined();
    await act(async () => {
      stopWaveButton!.click();
      await Promise.resolve();
    });
    expect(stopSubagentWave).toHaveBeenCalledWith("thread-1", ["sub-2a", "sub-2b"]);
    const alertBanner = container.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).toContain("Stopped 1 of 2 agents; failed:");
    expect(alertBanner?.textContent).toContain("Claude Reviewer (RPC timeout)");

    // Dismissing the banner removes it.
    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss wave stop failure banner"]',
    );
    expect(dismissButton).not.toBeNull();
    act(() => {
      dismissButton!.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Filter tabs: Attention shows operator-waiting + failed seats (excluding healthy active seats); Active shows only Wave 2 active seats.
    const attentionTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Attention"));
    expect(attentionTab).toBeDefined();
    act(() => {
      attentionTab!.click();
    });
    expect(container.textContent).toContain("Old Wave Failed Seat");
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).not.toContain("Claude Reviewer");

    const activeTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Active"));
    act(() => {
      activeTab!.click();
    });
    expect(container.textContent).toContain("Codex Implementer");
    expect(container.textContent).not.toContain("Old Wave Failed Seat");

    // Highlighting Wave 1 auto-switches filter if needed, expands Wave 1, and scrolls header into view.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    act(() => {
      useCockpitStore.getState().highlightWave("run-1:wave-0");
    });
    expect(container.textContent).toContain("Old Wave Failed Seat");
    expect(scrollIntoViewSpy).toHaveBeenCalled();

    // Load older waves footer button calls loadThreadSubagents.
    const loadOlderButton = findButtonByText(container, "Load older waves");
    expect(loadOlderButton).toBeDefined();
    await act(async () => {
      loadOlderButton!.click();
      await Promise.resolve();
    });
    expect(loadThreadSubagents).toHaveBeenCalledWith("thread-1");
  });

  it("DelegationWaveCard defaults to a compact anchor while Fleet is visible, exposes Focus in Fleet, and persists user expand/collapse overrides", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-a": makeTelemetry({
        key: "child-a",
        subagentId: "sub-a",
        owningThreadId: "thread-1",
        childThreadId: "child-a",
        waveId: "run-1:wave-0",
        title: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "thinking",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
      }),
      "child-b": makeTelemetry({
        key: "child-b",
        subagentId: "sub-b",
        owningThreadId: "thread-1",
        childThreadId: "child-b",
        waveId: "run-1:wave-0",
        title: "Seat Beta",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-b",
            requestId: "req-b",
            audience: "operator",
            summary: "Approve write",
            awaitingSinceMs: T0_MS + 2_000,
          },
        ],
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 2_000,
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    const highlightWave = vi.fn();
    const inspectSubagent = vi.fn();
    const openCompareWithKeys = vi.fn();
    useCockpitStore.setState({ highlightWave, inspectSubagent, openCompareWithKeys });

    // Fleet rail open: the active wave stays a compact anchor instead of duplicating the Fleet grid.
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={true} />);
    });
    expect(container.querySelector('[data-wave-card-mode="anchor"]')).not.toBeNull();
    expect(container.querySelector('[data-wave-expanded="false"]')).not.toBeNull();
    expect(container.textContent).toContain("Wave 1");
    expect(container.textContent).toContain("2 agents");
    expect(container.textContent).not.toContain("Seat Alpha");
    expect(useCockpitStore.getState().waveExpandedOverrideByKey["run-1:wave-0"]).toBeUndefined();

    const focusInFleetButton = findButtonByText(container, "Focus in Fleet");
    expect(focusInFleetButton).toBeDefined();
    act(() => {
      focusInFleetButton!.click();
    });
    expect(highlightWave).toHaveBeenCalledWith("run-1:wave-0");

    // Fleet hidden: the same active wave expands its agent grid inline by default.
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={false} />);
    });
    expect(container.querySelector('[data-wave-card-mode="grid"]')).not.toBeNull();
    expect(container.querySelector('[data-wave-expanded="true"]')).not.toBeNull();
    expect(container.textContent).toContain("Seat Alpha");
    expect(container.textContent).toContain("Seat Beta");

    // Collapsing inline persists in waveExpandedOverrideByKey and survives fleetVisible toggles.
    const toggleHeaderBtn = container.querySelector<HTMLButtonElement>(
      '[data-delegation-wave-id="run-1:wave-0"] button[aria-expanded]',
    )!;
    act(() => {
      toggleHeaderBtn.click();
    });
    expect(useCockpitStore.getState().waveExpandedOverrideByKey["run-1:wave-0"]).toBe(false);
    expect(container.textContent).not.toContain("Seat Alpha");

    // An explicit expand wins over the compact default even while Fleet is visible.
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={true} />);
    });
    expect(container.textContent).not.toContain("Seat Alpha");
    act(() => {
      toggleHeaderBtn.click();
    });
    expect(useCockpitStore.getState().waveExpandedOverrideByKey["run-1:wave-0"]).toBe(true);
    expect(container.querySelector('[data-wave-card-mode="anchor"]')).not.toBeNull();
    expect(container.textContent).toContain("Seat Alpha");
    const alphaChipButton = findButtonByText(container, "Seat Alpha");
    expect(alphaChipButton).toBeDefined();
    act(() => {
      alphaChipButton!.click();
    });
    expect(inspectSubagent).toHaveBeenCalledWith({
      key: "child-a",
      owningThreadId: "thread-1",
      subagentId: "sub-a",
      childThreadId: "child-a",
      origin: "app_owned",
    });
  });

  it("LiveChildInspector renders app_owned tabs + Direct Steer dispatch AND provider_native snapshot refresh without extra thread subscriptions", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 22 });
    const refreshNativeChildWork = vi.fn().mockResolvedValue(undefined);
    const inspectSubagentSpy = vi.fn();

    const commandItem: WireOrchestrationV2CommandExecutionTurnItem = {
      type: "command_execution",
      id: "item-cmd-1",
      threadId: "child-1",
      runId: "child-run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      input: "vp test run src/state/fleetReducer.test.ts",
      title: "Run fleet tests",
      output: "All tests passed",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const assistantItem: WireOrchestrationV2AssistantMessageTurnItem = {
      type: "assistant_message",
      id: "item-asst-1",
      threadId: "child-1",
      runId: "child-run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      messageId: "msg-asst-1",
      text: "## Summary\nAll checks are green.",
      streaming: false,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const childProjection = makeBaseProjection("child-1", {
      runs: [makeActiveRun("child-1", "child-run-1")],
      turnItems: [commandItem, assistantItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-1",
          sourceItemId: commandItem.id,
          item: commandItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: "child-1",
          sourceItemId: assistantItem.id,
          item: assistantItem,
        },
      ],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          waveId: "run-1:wave-0",
          title: "App-Owned Worker",
          providerDriver: "codex",
          providerInstanceId: "codex",
          model: "gpt-6.2-astra",
          phase: "tool_running",
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      dispatchCommand,
      refreshNativeChildWork,
      inspectSubagent: inspectSubagentSpy,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("App-Owned Worker");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Running tool",
    );
    expect(container.textContent).not.toContain("live stream");
    expect(container.textContent).toContain("Run fleet tests");
    expect(container.textContent).toContain("All checks are green.");

    // Switch to Tools tab -> shows command item, hides assistant prose.
    const toolsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Tools"),
    );
    act(() => {
      toolsTab!.click();
    });
    expect(container.textContent).toContain("Run fleet tests");
    expect(container.textContent).not.toContain("All checks are green.");

    // Switch to Latest message tab (active child) -> shows assistant markdown.
    const finalTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Latest message"),
    );
    expect(finalTab).toBeDefined();
    act(() => {
      finalTab!.click();
    });
    await flushMarkdownRender();
    expect(container.textContent).toContain("All checks are green.");

    // Direct Steer footer: Ctrl+Enter steers active run; Enter queues after active run.
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    );
    expect(textarea).not.toBeNull();

    act(() => {
      setNativeTextareaValue(textarea!, "Focus on the auth edge case");
    });
    await act(async () => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "child-1",
        text: "Focus on the auth edge case",
        deliveryIntent: "steer",
        dispatchMode: { type: "steer_active", targetRunId: "child-run-1" },
      }),
    );

    act(() => {
      setNativeTextareaValue(textarea!, "Then run typecheck");
    });
    await act(async () => {
      textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "child-1",
        text: "Then run typecheck",
        explicitQueue: true,
        dispatchMode: { type: "queue_after_active" },
      }),
    );

    // Switch to provider_native snapshot mode.
    const nativeWork: WireOrchestrationV2NativeChildWork = {
      conversationId: "native-conv-9",
      role: "auditor",
      prompt: "Audit SQL queries",
      steps: [
        {
          index: 0,
          type: "assistant",
          status: "completed",
          text: "Checked parameterized bindings.",
          toolCalls: [{ name: "grep_search", input: '{"pattern":"SELECT"}' }],
        },
      ],
      truncated: false,
    };

    act(() => {
      useCockpitStore.setState({
        inspectorTab: "all",
        subagentTelemetryByKey: {
          "native-sub-9": makeTelemetry({
            key: "native-sub-9",
            subagentId: "native-sub-9",
            owningThreadId: "thread-1",
            childThreadId: null,
            origin: "provider_native",
            nativeSessionId: "native-conv-9",
            title: "Native Auditor",
            providerDriver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            model: "opus-5.5",
            phase: "completed",
            completedAtMs: T0_MS + 9_000,
          }),
        },
        inspectedChild: {
          target: {
            key: "native-sub-9",
            owningThreadId: "thread-1",
            subagentId: "native-sub-9",
            childThreadId: null,
            origin: "provider_native",
          },
          activeThread: createInitialActiveThreadState(),
          nativeWork,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: T0_MS + 9_000,
        },
      });
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("Native Auditor");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Completed",
    );
    expect(container.textContent).toContain("Snapshot");
    expect(container.textContent).not.toContain("Snapshot · provider_native");
    expect(container.textContent).toContain("Checked parameterized bindings.");
    expect(container.textContent).toContain("grep_search");
    expect(container.textContent).toContain(
      "Provider-native subagent · managed by parent session (read-only)",
    );
    // Completed child labels Tab 3 "Result".
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).some((tab) =>
        tab.textContent?.includes("Result"),
      ),
    ).toBe(true);
    // No Direct Steer composer for provider_native children.
    expect(
      container.querySelector('textarea[aria-label="Direct steer or follow-up message"]'),
    ).toBeNull();

    const refreshButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh native child snapshot"]',
    );
    expect(refreshButton).not.toBeNull();
    await act(async () => {
      refreshButton!.click();
      await Promise.resolve();
    });
    expect(refreshNativeChildWork).toHaveBeenCalledTimes(1);
    expect(inspectSubagentSpy).not.toHaveBeenCalled();
  });

  it("CouncilCompare renders 6-seat Verdict Strip with parsed verdicts, switches seats with 0 extra WS calls, sync-scrolls headings to Blockers, and inserts structured digest into Composer", async () => {
    const getTurnItem = vi.fn();
    const inspectSubagent = vi.fn();

    const seatSpecs: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly driver: string;
      readonly model: string;
      readonly markdown: string;
    }> = [
      {
        id: "seat-1",
        title: "Codex Security",
        driver: "codex",
        model: "gpt-6.2-astra",
        markdown: [
          "## Verdict",
          "BLOCK",
          "",
          "## Blockers",
          "- Missing token signature check on webhook endpoint",
          "- Unbounded payload allocation in decoder",
          "",
          "## Majors",
          "- Missing retry jitter",
          "",
          "## Summary",
          "Fix signature verification before merge.",
        ].join("\n"),
      },
      {
        id: "seat-2",
        title: "Claude Architecture",
        driver: "claudeAgent",
        model: "opus-5.5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Minors",
          "- Rename helper for clarity",
          "",
          "## Summary",
          "Clean separation of concerns.",
        ].join("\n"),
      },
      {
        id: "seat-3",
        title: "Gemini Perf",
        driver: "antigravity",
        model: "gemini-3-pro",
        markdown: [
          "## Verdict",
          "CHANGES REQUESTED",
          "",
          "## Blockers",
          "None",
          "",
          "## Majors",
          "- Avoid O(n^2) sort inside render loop",
          "",
          "## Summary",
          "Memoize wave grouping.",
        ].join("\n"),
      },
      {
        id: "seat-4",
        title: "GLM Contracts",
        driver: "glm",
        model: "glm-5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Summary",
          "Wire schemas match cleanly.",
        ].join("\n"),
      },
      {
        id: "seat-5",
        title: "Codex Tests",
        driver: "codex",
        model: "gpt-6.1-sol",
        markdown: [
          "## Verdict",
          "BLOCK",
          "",
          "## Blockers",
          "- Flaky timer cleanup in unit suite",
          "",
          "## Summary",
          "Stabilize fake timer teardown.",
        ].join("\n"),
      },
      {
        id: "seat-6",
        title: "Claude UX",
        driver: "claudeAgent",
        model: "sonnet-5",
        markdown: [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None",
          "",
          "## Summary",
          "Typography and density are crisp.",
        ].join("\n"),
      },
    ];

    const subagents = seatSpecs.map((seat, idx) =>
      makeSubagentRecord({
        id: seat.id,
        threadId: "thread-council",
        driver: seat.driver,
        providerInstanceId: seat.driver,
        title: seat.title,
        model: seat.model,
        result: seat.markdown,
        startedAt: new Date(T0_MS + idx * 1_000).toISOString(),
        updatedAt: new Date(T0_MS + 10_000 + idx * 1_000).toISOString(),
        completedAt: new Date(T0_MS + 10_000 + idx * 1_000).toISOString(),
      }),
    );

    const summaries = seatSpecs.map((seat, idx) =>
      makeSummary({
        key: seat.id,
        subagentId: seat.id,
        threadId: "thread-council",
        driver: seat.driver,
        providerInstanceId: seat.driver,
        title: seat.title,
        model: seat.model,
        waveId: "run-2:wave-0",
        startedAtMs: T0_MS + idx * 1_000,
        updatedAtMs: T0_MS + 10_000 + idx * 1_000,
        completedAtMs: T0_MS + 10_000 + idx * 1_000,
      }),
    );

    useCockpitStore.setState({
      activeThreadId: "thread-council",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-council",
        projection: makeBaseProjection("thread-council", { subagents }),
      },
      threadSubagentsByThreadId: {
        "thread-council": {
          entries: summaries,
          nextCursor: null,
          loading: false,
          loaded: true,
        },
      },
      getTurnItem,
      inspectSubagent,
    });

    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-council" />);
    });
    await flushMarkdownRender();

    // All 6 seats rendered in the pinned Verdict Strip with SVG provider icons & parsed verdicts.
    const stripSeats = Array.from(container.querySelectorAll("button[data-verdict-seat-key]"));
    expect(stripSeats).toHaveLength(6);
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="gemini"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="glm"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);
    expect(stripSeats[0]?.textContent).toContain("BLOCK");
    expect(stripSeats[0]?.textContent).toContain("B:2 M:1 m:0");
    expect(stripSeats[1]?.textContent).toContain("APPROVE");
    expect(stripSeats[1]?.textContent).toContain("B:0 M:0 m:1");
    expect(stripSeats[2]?.textContent).toContain("CHANGES REQUESTED");

    // Click through seats 3 and 5 -> caps open columns at 3, shows replacement feedback, and makes 0 WS calls.
    act(() => {
      (stripSeats[2] as HTMLButtonElement).click();
    });
    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(3);

    act(() => {
      (stripSeats[4] as HTMLButtonElement).click();
    });
    const openColumnKeys = Array.from(
      container.querySelectorAll("article[data-compare-column-key]"),
    ).map((el) => el.getAttribute("data-compare-column-key"));
    expect(openColumnKeys).toEqual(["seat-2", "seat-3", "seat-5"]);
    const limitNotice = container.querySelector('[role="status"]');
    expect(limitNotice?.textContent).toContain("Showing 3 of 6: replaced oldest column");
    expect(limitNotice?.textContent).toContain("Codex Security");
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(inspectSubagent).not.toHaveBeenCalled();
    await flushMarkdownRender();

    // Heading Section-Sync: clicking "Blockers" updates EVERY open column's scrollTop directly without scrollIntoView leaks.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    const scrollContainers = Array.from(
      container.querySelectorAll<HTMLDivElement>("[data-compare-scroll-key]"),
    );
    expect(scrollContainers).toHaveLength(3);
    for (const [idx, scrollEl] of scrollContainers.entries()) {
      scrollEl.getBoundingClientRect = () =>
        ({
          top: 100,
          bottom: 500,
          left: 0,
          right: 400,
          width: 400,
          height: 400,
          x: 0,
          y: 100,
          toJSON: () => ({}),
        }) as DOMRect;
      const blockersH2 = Array.from(scrollEl.querySelectorAll("h2")).find(
        (h) => (h.textContent ?? "").trim() === "Blockers",
      );
      expect(blockersH2).toBeDefined();
      blockersH2!.getBoundingClientRect = () =>
        ({
          top: 320 + idx * 40,
          bottom: 344 + idx * 40,
          left: 0,
          right: 400,
          width: 400,
          height: 24,
          x: 0,
          y: 320 + idx * 40,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const syncBar = container.querySelector('[aria-label="Heading section sync"]');
    expect(syncBar).not.toBeNull();
    const blockersSyncButton = findButtonByText(syncBar!, "Blockers");
    expect(blockersSyncButton).toBeDefined();

    act(() => {
      blockersSyncButton!.click();
    });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollContainers.map((el) => el.scrollTop)).toEqual([220, 260, 300]);

    // Copy & Insert Digest buttons cover the whole round, not just the 3 visible columns.
    expect(findButtonByText(container, "Copy Digest (6 seats)")).toBeDefined();
    const insertButton = findButtonByText(container, "Insert Digest (6 seats)");
    expect(insertButton).toBeDefined();
    act(() => {
      insertButton!.click();
    });

    const draft = useCockpitStore.getState().draftsByThreadId["thread-council"];
    expect(draft?.text).toContain("## Council Compare Digest");
    expect(draft?.text).toContain("| Claude Architecture |");
    expect(draft?.text).toContain("| Gemini Perf |");
    expect(draft?.text).toContain("| Codex Tests |");
    expect(draft?.text).toContain("Flaky timer cleanup in unit suite");
    expect(draft?.text).toContain("| Codex Security |");
    expect(draft?.text).toContain("| GLM Contracts |");
    expect(draft?.text).toContain("| Claude UX |");
    expect(draft?.text).toContain("**Coverage:** 6 seats · 6 full reports");
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(inspectSubagent).not.toHaveBeenCalled();
  });

  it("LiveChildInspector routes Stop through unified stopSubagent, preserves steer draft across late childThreadId key resolution, and renders live timeline for provider_native with childThreadId without Direct Steer", async () => {
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const nativeCmdItem: WireOrchestrationV2CommandExecutionTurnItem = {
      type: "command_execution",
      id: "item-native-cmd-1",
      threadId: "child-native-1",
      runId: "run-native-1",
      nodeId: "node-n1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      input: "rg sanitizeDiagramSvg",
      title: "Search sanitizer",
      output: "found",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };

    const nativeChildProjection = makeBaseProjection("child-native-1", {
      runs: [makeActiveRun("child-native-1", "run-native-1")],
      turnItems: [nativeCmdItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "child-native-1",
          sourceItemId: nativeCmdItem.id,
          item: nativeCmdItem,
        },
      ],
    });

    // 1. Start inspecting an app_owned child whose key updates on late childThreadId resolution.
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "sub-late-1": makeTelemetry({
          key: "sub-late-1",
          subagentId: "sub-late-1",
          owningThreadId: "thread-1",
          childThreadId: "child-late-1",
          waveId: "run-9:wave-0",
          title: "Late Bound Worker",
          phase: "thinking",
        }),
      },
      inspectedChild: {
        target: {
          key: "sub-late-1",
          owningThreadId: "thread-1",
          subagentId: "sub-late-1",
          childThreadId: "child-late-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-late-1",
          synchronized: true,
          projection: makeBaseProjection("child-late-1"),
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      stopSubagent,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    const steerBox = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    act(() => {
      setNativeTextareaValue(steerBox, "Keep this draft intact");
    });
    expect(steerBox.value).toBe("Keep this draft intact");

    // Simulate late key transition from subagentId -> childThreadId while subagentId stays unchanged.
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: {
            ...state.inspectedChild.target!,
            key: "child-late-1",
          },
        },
      }));
    });
    const steerBoxAfter = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(steerBoxAfter.value).toBe("Keep this draft intact");

    // Stop button invokes unified stopSubagent.
    const stopBtn = findButtonByText(container, "Stop")!;
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-late-1",
      childThreadId: "child-late-1",
      runId: "run-9",
    });

    // 2. Claude/Codex provider_native child WITH childThreadId renders live timeline WITHOUT Direct Steer.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "child-native-1": makeTelemetry({
            key: "child-native-1",
            subagentId: "sub-native-live",
            owningThreadId: "thread-1",
            childThreadId: "child-native-1",
            origin: "provider_native",
            title: "Claude Native Live Child",
            providerDriver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            phase: "tool_running",
          }),
        },
        inspectedChild: {
          target: {
            key: "child-native-1",
            owningThreadId: "thread-1",
            subagentId: "sub-native-live",
            childThreadId: "child-native-1",
            origin: "provider_native",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-native-1",
            synchronized: true,
            projection: nativeChildProjection,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    expect(container.textContent).toContain("Claude Native Live Child");
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Running tool",
    );
    expect(container.textContent).not.toContain("live stream");
    expect(container.textContent).not.toContain("Snapshot");
    expect(container.textContent).toContain("Search sanitizer");
    expect(container.textContent).toContain(
      "Provider-native subagent · managed by parent session (read-only)",
    );
    expect(
      container.querySelector('textarea[aria-label="Direct steer or follow-up message"]'),
    ).toBeNull();
  });

  it("CouncilCompare navigates exact duplicate heading occurrences and retries failed getTurnItem hydration on reconnect without aborting on telemetry ticks", async () => {
    let resolveSecondAttempt: ((value: unknown) => void) | null = null;
    const getTurnItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("WebSocket disconnected"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondAttempt = resolve;
          }),
      );

    const dupMarkdown = [
      "## Verdict",
      "CHANGES REQUESTED",
      "",
      "## Check `foo_bar`",
      "First occurrence notes",
      "",
      "## Check `foo_bar`",
      "Second occurrence notes",
    ].join("\n");

    const subTurnItem = {
      id: "turn-item-sub-hydrate",
      type: "subagent" as const,
      threadId: "thread-retry",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: "Hydrated Reviewer",
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      subagentId: "sub-hydrate",
      childThreadId: null,
      origin: "app_owned" as const,
      providerInstanceId: "codex",
      driver: "codex",
      prompt: "Audit changes",
      progress: "Completed audit",
      result: null,
      resultOmitted: true as const,
    };

    useCockpitStore.setState({
      activeThreadId: "thread-retry",
      connectionState: "reconnecting",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-retry",
        projection: makeBaseProjection("thread-retry", {
          turnItems: [subTurnItem],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "local",
              sourceThreadId: "thread-retry",
              sourceItemId: subTurnItem.id,
              item: subTurnItem,
            },
          ],
        }),
      },
      getTurnItem,
    });

    await act(async () => {
      root.render(<CouncilCompare threadId="thread-retry" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(1);

    // Reconnecting transitions connectionState to "connected" -> retries failed getTurnItem.
    await act(async () => {
      useCockpitStore.setState({ connectionState: "connected" });
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(resolveSecondAttempt).not.toBeNull();

    // An unrelated telemetry tick arrives mid-flight -> MUST NOT cancel the in-flight hydration!
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "unrelated-sub": makeTelemetry({
            key: "unrelated-sub",
            subagentId: "unrelated-sub",
            owningThreadId: "thread-other",
            updatedAtMs: T0_MS + 99_000,
          }),
        },
      });
    });

    await act(async () => {
      resolveSecondAttempt!({
        item: { ...subTurnItem, result: dupMarkdown, resultOmitted: false },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMarkdownRender();

    expect(container.textContent).toContain("Second occurrence notes");

    // Tucked Outline toggle expands per-column headings; clicking the SECOND duplicate `Check foo_bar` scrolls container scrollTop to the SECOND <h2>, not the first.
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const column = container.querySelector('article[data-compare-column-key="sub-hydrate"]')!;
    const scrollContainer = column.querySelector<HTMLDivElement>("[data-compare-scroll-key]")!;
    scrollContainer.getBoundingClientRect = () =>
      ({
        top: 50,
        bottom: 450,
        left: 0,
        right: 400,
        width: 400,
        height: 400,
        x: 0,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;
    const h2Nodes = Array.from(column.querySelectorAll("h2")).filter((el) =>
      (el.textContent ?? "").includes("Check"),
    );
    expect(h2Nodes).toHaveLength(2);
    h2Nodes[0]!.getBoundingClientRect = () =>
      ({
        top: 150,
        bottom: 174,
        left: 0,
        right: 400,
        width: 400,
        height: 24,
        x: 0,
        y: 150,
        toJSON: () => ({}),
      }) as DOMRect;
    h2Nodes[1]!.getBoundingClientRect = () =>
      ({
        top: 410,
        bottom: 434,
        left: 0,
        right: 400,
        width: 400,
        height: 24,
        x: 0,
        y: 410,
        toJSON: () => ({}),
      }) as DOMRect;

    const outlineToggleBtn = findButtonByText(column, "Outline (");
    expect(outlineToggleBtn).toBeDefined();
    expect(outlineToggleBtn?.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      outlineToggleBtn!.click();
    });

    const outlineButtons = Array.from(
      column.querySelectorAll("[data-compare-column-outline] button"),
    ).filter((btn) => (btn.textContent ?? "").includes("Check"));
    expect(outlineButtons).toHaveLength(2);

    act(() => {
      (outlineButtons[1] as HTMLButtonElement).click();
    });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollContainer.scrollTop).toBe(360);
  });

  it("LiveChildInspector persists steer drafts across child A -> child B -> child A, targets Review in Needs You with { childKey, requestId }, and exposes quarter-tile Nav Rail + Back controls", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 900,
      configurable: true,
      writable: true,
    });
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 31 });
    const childProjectionA = makeBaseProjection("child-a", {
      runs: [makeActiveRun("child-a", "run-child-a")],
      runtimeRequests: [
        {
          id: "req-child-a",
          nodeId: "node-a",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-a" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
    });
    const childProjectionB = makeBaseProjection("child-b", {
      runs: [makeActiveRun("child-b", "run-child-b")],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      halfTileMode: "inspect",
      subagentTelemetryByKey: {
        "child-a": makeTelemetry({
          key: "child-a",
          subagentId: "sub-a",
          owningThreadId: "thread-1",
          childThreadId: "child-a",
          title: "Worker Alpha",
          providerDriver: "codex",
          providerInstanceId: "codex",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "child-a",
              requestId: "req-child-a",
              audience: "operator",
              summary: "Approve command",
              awaitingSinceMs: T0_MS + 1_000,
            },
          ],
        }),
        "child-b": makeTelemetry({
          key: "child-b",
          subagentId: "sub-b",
          owningThreadId: "thread-1",
          childThreadId: "child-b",
          title: "Worker Beta",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          phase: "thinking",
        }),
      },
      inspectedChild: {
        target: {
          key: "child-a",
          owningThreadId: "thread-1",
          subagentId: "sub-a",
          childThreadId: "child-a",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-a",
          synchronized: true,
          projection: childProjectionA,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      dispatchCommand,
    });

    act(() => {
      root.render(<LiveChildInspector />);
    });

    // Quarter-tile Nav Rail button + Back button appear in narrow inspector header.
    const navToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation rail (Alt+1)"]',
    );
    expect(navToggle).not.toBeNull();
    act(() => {
      navToggle!.click();
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);

    // Type steer draft on Child A.
    const textareaA = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    act(() => {
      setNativeTextareaValue(textareaA, "Keep auth tokens scoped");
    });
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-a"]).toBe(
      "Keep auth tokens scoped",
    );

    // Switch to Child B -> starts empty, type separate draft.
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          target: {
            key: "child-b",
            owningThreadId: "thread-1",
            subagentId: "sub-b",
            childThreadId: "child-b",
            origin: "app_owned",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-b",
            synchronized: true,
            projection: childProjectionB,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    const textareaB = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(textareaB.value).toBe("");
    act(() => {
      setNativeTextareaValue(textareaB, "Check migration indexes");
    });

    // Switch back to Child A -> draft survives intact!
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          target: {
            key: "child-a",
            owningThreadId: "thread-1",
            subagentId: "sub-a",
            childThreadId: "child-a",
            origin: "app_owned",
          },
          activeThread: {
            ...createInitialActiveThreadState(),
            threadId: "child-a",
            synchronized: true,
            projection: childProjectionA,
          },
          nativeWork: null,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: null,
        },
      });
    });

    const textareaAAgain = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(textareaAAgain.value).toBe("Keep auth tokens scoped");

    // Successful steer clears Child A's draft while preserving Child B's draft.
    const steerBtn = findButtonByText(container, "Steer")!;
    await act(async () => {
      steerBtn.click();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-a"]).toBeUndefined();
    expect(useCockpitStore.getState().inspectorSteerDraftsByChildKey["child-b"]).toBe(
      "Check migration indexes",
    );

    // "Review in Needs You" targets { childKey, requestId } and switches quarter-tile mode back to orchestrate.
    const reviewInNeedsYouBtn = findButtonByText(container, "Review in Needs You");
    expect(reviewInNeedsYouBtn).toBeDefined();
    const prevNonce = useCockpitStore.getState().focusNeedsYouNonce;
    act(() => {
      reviewInNeedsYouBtn!.click();
    });
    expect(useCockpitStore.getState().focusNeedsYouTarget).toEqual({
      nonce: prevNonce + 1,
      childKey: "child-a",
      requestId: "req-child-a",
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
  });

  it("resolveCompareCandidateKeys unifies 0, 1, and 2+ pins across FleetRail and CouncilCompare, deduplicates Fleet card summary == title, and Copy Digest covers the whole round", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "seat-a": makeTelemetry({
        key: "seat-a",
        subagentId: "seat-a",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Alpha",
        currentActivityLabel: "Seat Alpha",
        latestSnippet: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "completed",
        startedAtMs: T0_MS + 10_000,
        completedAtMs: T0_MS + 20_000,
      }),
      "seat-b": makeTelemetry({
        key: "seat-b",
        subagentId: "seat-b",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Beta",
        currentActivityLabel: "Diffing schema",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "completed",
        startedAtMs: T0_MS + 11_000,
        completedAtMs: T0_MS + 21_000,
      }),
      "seat-c": makeTelemetry({
        key: "seat-c",
        subagentId: "seat-c",
        owningThreadId: "thread-u",
        waveId: "run-2:wave-0",
        title: "Seat Gamma",
        currentActivityLabel: "Reviewing styles",
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        phase: "completed",
        startedAtMs: T0_MS + 12_000,
        completedAtMs: T0_MS + 22_000,
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-u",
      telemetryByKey,
      summaries: [],
      projection: null,
    });

    // 0 pins -> full wave in order.
    expect(resolveCompareCandidateKeys(agents, [])).toEqual(["seat-a", "seat-b", "seat-c"]);
    // 1 pin -> pinned seat first, followed by remaining wave peers (never a 1-column dead end).
    expect(resolveCompareCandidateKeys(agents, ["seat-c"])).toEqual(["seat-c", "seat-a", "seat-b"]);
    // 2+ pins -> exact valid pinned seats in pin order, ignoring stale keys.
    expect(resolveCompareCandidateKeys(agents, ["stale-key", "seat-c", "seat-a"])).toEqual([
      "seat-c",
      "seat-a",
    ]);

    const subagents = [
      makeSubagentRecord({
        id: "seat-a",
        threadId: "thread-u",
        title: "Seat Alpha",
        driver: "codex",
        providerInstanceId: "codex",
        result: "## Verdict\nAPPROVE\n\n## Summary\nAlpha looks good.",
      }),
      makeSubagentRecord({
        id: "seat-b",
        threadId: "thread-u",
        title: "Seat Beta",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        result: "## Verdict\nBLOCK\n\n## Blockers\n- Beta blocker item",
      }),
      makeSubagentRecord({
        id: "seat-c",
        threadId: "thread-u",
        title: "Seat Gamma",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        result: "## Verdict\nCHANGES REQUESTED\n\n## Majors\n- Gamma major item",
      }),
    ];

    useCockpitStore.setState({
      activeThreadId: "thread-u",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-u",
        projection: makeBaseProjection("thread-u", { subagents }),
      },
      subagentTelemetryByKey: telemetryByKey,
      pinnedCompareKeysByThreadId: { "thread-u": ["seat-c"] },
    });

    // FleetRail: deduplicates summary equal to title, labels Compare as "Compare wave" for 1 pin, and opens Compare without clobbering pins.
    act(() => {
      root.render(<FleetRail threadId="thread-u" />);
    });
    const alphaCard = container.querySelector('[data-fleet-agent-key="seat-a"]')!;
    const alphaMatches = (alphaCard.textContent ?? "").match(/Seat Alpha/gu) ?? [];
    expect(alphaMatches).toHaveLength(1);
    const compareWaveBtn = findButtonByText(container, "Compare wave");
    expect(compareWaveBtn).toBeDefined();
    act(() => {
      compareWaveBtn!.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-u"]).toEqual(["seat-c"]);

    // With 2 pins, FleetRail labels Compare as "Compare pinned (2)".
    act(() => {
      useCockpitStore.getState().togglePinForCompare("thread-u", "seat-a");
    });
    expect(findButtonByText(container, "Compare pinned (2)")).toBeDefined();

    // Reset to 1 pin and mount CouncilCompare -> Seat Gamma is opened FIRST alongside Seat Alpha (2 visible columns).
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    Object.defineProperty(window, "innerWidth", {
      value: 900,
      configurable: true,
      writable: true,
    });
    act(() => {
      useCockpitStore.setState({
        pinnedCompareKeysByThreadId: { "thread-u": ["seat-c"] },
        compareOpen: true,
      });
      root.render(<CouncilCompare threadId="thread-u" />);
    });
    await flushMarkdownRender();

    const visibleKeys = Array.from(
      container.querySelectorAll("article[data-compare-column-key]"),
    ).map((el) => el.getAttribute("data-compare-column-key"));
    expect(visibleKeys).toEqual(["seat-c", "seat-a"]);

    const copyBtn = findButtonByText(container, "Copy Digest (3 seats)");
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedMarkdown = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedMarkdown).toContain("| Seat Gamma |");
    expect(copiedMarkdown).toContain("| Seat Alpha |");
    expect(copiedMarkdown).toContain("| Seat Beta |");

    // Quarter-tile Nav Rail button in Compare header opens nav overlay.
    const compareNavBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open navigation rail (Alt+1)"]',
    );
    expect(compareNavBtn).not.toBeNull();
    act(() => {
      compareNavBtn!.click();
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
  });

  it("DelegationWaveCard renders Tool details (4) collapsed by default with 0 getTurnItem RPCs and fetches lazily only on expand", async () => {
    const getTurnItem = vi.fn().mockResolvedValue({
      item: {
        type: "dynamic_tool",
        id: "tool-del-2",
        threadId: "thread-1",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "Delegate Beta",
        toolName: "delegate_task",
        input: { role: "reviewer", title: "Seat Beta", task: "Inspect SQL bindings" },
        output: { taskId: "sub-b", status: "launched" },
        outputOmitted: false,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
      } satisfies WireOrchestrationV2DynamicToolTurnItem,
    });

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-a": makeTelemetry({
        key: "child-a",
        subagentId: "sub-a",
        owningThreadId: "thread-1",
        childThreadId: "child-a",
        waveId: "run-1:wave-0",
        title: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
      }),
      "child-b": makeTelemetry({
        key: "child-b",
        subagentId: "sub-b",
        owningThreadId: "thread-1",
        childThreadId: "child-b",
        waveId: "run-1:wave-0",
        title: "Seat Beta",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    const foldedTools: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem> = [1, 2, 3, 4].map(
      (idx) => ({
        type: "dynamic_tool",
        id: `tool-del-${idx}`,
        threadId: "thread-1",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: idx,
        status: "completed",
        title: `Delegate Seat ${idx}`,
        toolName: "delegate_task",
        input: { title: `Seat ${idx}` },
        outputOmitted: true,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
      }),
    );

    useCockpitStore.setState({ getTurnItem });

    act(() => {
      root.render(
        <DelegationWaveCard
          threadId="thread-1"
          wave={wave}
          fleetVisible={true}
          foldedDelegationTools={foldedTools}
        />,
      );
    });

    // Renders SVG provider icon cluster with zero raw glyphs.
    expect(container.querySelector('[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector('[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.textContent).not.toMatch(/[◆▲●■]/u);

    // Collapsed by default -> 0 getTurnItem calls.
    const toggleBtn = findButtonByText(container, "Tool details (4)");
    expect(toggleBtn).toBeDefined();
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-wave-tool-details-drawer="true"]')).toBeNull();
    expect(getTurnItem).not.toHaveBeenCalled();

    // Expanding the drawer lists all 4 calls while still issuing 0 getTurnItem RPCs.
    act(() => {
      toggleBtn!.click();
    });
    expect(toggleBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll("[data-folded-tool-id]")).toHaveLength(4);
    expect(getTurnItem).not.toHaveBeenCalled();

    // Expanding an individual folded call triggers lazy getTurnItem for that call ONLY.
    const secondToolBtn = container.querySelector<HTMLButtonElement>(
      '[data-folded-tool-id="tool-del-2"] button',
    );
    expect(secondToolBtn).not.toBeNull();
    await act(async () => {
      secondToolBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(getTurnItem).toHaveBeenCalledWith("thread-1", "tool-del-2");
    expect(container.textContent).toContain("Inspect SQL bindings");
    expect(container.textContent).toContain("launched");
  });

  it("FleetRail renders a calm empty state without duplicated thread details when a thread has 0 subagents", () => {
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      activeThreadId: "thread-empty",
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "Hobotnica",
            workspaceRoot: "/repo",
            defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-empty",
        projection: makeBaseProjection("thread-empty", {
          providerThreads: [
            {
              id: "pt-empty",
              driver: "codex",
              providerInstanceId: "codex",
              providerSessionId: null,
              appThreadId: "thread-empty",
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: T0,
              updatedAt: T0,
              contextUsage: { usedTokens: 42_000, maxTokens: 200_000 },
            },
          ],
        }),
      },
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          version: "1.0.0",
          checkedAt: T0,
          auth: { status: "authenticated" },
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "5h",
                kind: "session",
                label: "5h window",
                usedPercent: 25,
              },
            ],
          },
        },
      ],
      subagentTelemetryByKey: {},
      openInEditor,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-empty" />);
    });

    // Thread context, quota, and editor entry live in the header; empty Fleet stays a calm empty state.
    expect(container.textContent).toBe("FleetNo subagents on this thread yet.");
    expect(container.textContent).not.toContain("42.0k / 200k");
    expect(container.textContent).not.toContain("5h window");
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(findButtonByText(container, "Compare wave")).toBeUndefined();
    expect(findButtonByText(container, "Open workspace in editor")).toBeUndefined();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("ElapsedTimer quiet format stays empty under 90s, surfaces quiet stall tag at 90s with 0 extra renders, and clears on completion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    act(() => {
      root.render(
        <Profiler id="quiet-timer" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} format="quiet" />
        </Profiler>,
      );
    });

    const span = container.querySelector("span")!;
    expect(span.className).toContain("empty:hidden");
    expect(span.textContent).toBe("");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(89_000);
    expect(span.textContent).toBe("");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span.textContent).toBe("quiet 1m");
    expect(renderCount).toBe(1);

    act(() => {
      root.render(
        <Profiler id="quiet-timer" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={T0_MS + 100_000} format="quiet" />
        </Profiler>,
      );
    });
    expect(span.textContent).toBe("");
    expect(getActiveElapsedTimerCount()).toBe(0);
  });

  it("DelegationWaveCard defaults completed waves collapsed with frozen timer, caps avatar cluster at 6 +N, and toggles W4 planProgress checklist", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 600_000);

    const completedTelemetry: Record<string, WireSubagentTelemetryEntry> = {};
    for (let idx = 1; idx <= 8; idx += 1) {
      completedTelemetry[`done-${idx}`] = makeTelemetry({
        key: `done-${idx}`,
        subagentId: `sub-done-${idx}`,
        owningThreadId: "thread-w",
        childThreadId: `done-${idx}`,
        waveId: "run-1:wave-0",
        role: "review",
        title: `Reviewer ${idx}`,
        phase: "completed",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 102_000,
        // Deliberately omit completedAtMs on last seat to prove fallback freezes timer at max(updatedAtMs).
        completedAtMs: idx === 8 ? null : T0_MS + 90_000,
        planProgress:
          idx === 1
            ? {
                completed: 2,
                total: 3,
                currentStep: "Check edge cases",
                steps: [
                  { text: "Audit auth guards", status: "completed" },
                  { text: "Review SQL bindings", status: "completed" },
                  { text: "Check edge cases", status: "running" },
                ],
              }
            : null,
      });
    }

    const agents = selectFleetAgentsForThread({
      threadId: "thread-w",
      telemetryByKey: completedTelemetry,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    act(() => {
      root.render(<DelegationWaveCard threadId="thread-w" wave={wave} fleetVisible={false} />);
    });

    // Cleanly completed wave defaults collapsed to 1 crisp line with frozen 1m 42s timer and +2 avatar overflow.
    expect(container.querySelector('[data-wave-expanded="false"]')).not.toBeNull();
    expect(container.querySelector('[data-wave-avatar-overflow="true"]')?.textContent).toBe("+2");
    expect(container.textContent).toContain("✓8");
    expect(container.textContent).toContain("1m 42s");
    expect(getActiveElapsedTimerCount()).toBe(0);
    expect(container.textContent).not.toContain("Reviewer 1");

    // Expanding inline reveals rows and W4 clickable checklist preview.
    const toggleBtn = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    act(() => {
      toggleBtn.click();
    });
    expect(container.textContent).toContain("Reviewer 1");
    expect(container.textContent).toContain("Check edge cases");

    const checklistToggle = findButtonByText(container, "2/3");
    expect(checklistToggle).toBeDefined();
    act(() => {
      checklistToggle!.click();
    });
    const stepsList = container.querySelector('[data-plan-steps-preview="true"]');
    expect(stepsList).not.toBeNull();
    expect(stepsList?.textContent).toContain("Audit auth guards");
    expect(stepsList?.textContent).toContain("Review SQL bindings");
  });

  it("FleetRail drops duplicate Attention banner and Details drawer, excludes stopped agents from Attention filter, surfaces collisions + Open as full thread, and handles roving tabs + j/k/r keys", () => {
    const selectThread = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-old-wait": makeTelemetry({
        key: "child-old-wait",
        subagentId: "sub-old-wait",
        owningThreadId: "thread-fleet",
        childThreadId: "child-old-wait",
        waveId: "run-1:wave-0",
        title: "Wave 1 Approver",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        cwd: "/repo-wt-1",
        phase: "awaiting_approval",
        tokenUsage: { totalTokens: 18_400 },
        toolCallCount: 12,
        workingSet: [{ path: "src/auth.ts", op: "edit", at: T0_MS + 1_000, source: "push" }],
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-old-wait",
            requestId: "req-w1",
            audience: "operator",
            summary: "Run schema push",
            awaitingSinceMs: T0_MS + 1_000,
          },
        ],
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 2_000,
      }),
      "child-stopped": makeTelemetry({
        key: "child-stopped",
        subagentId: "sub-stopped",
        owningThreadId: "thread-fleet",
        childThreadId: "child-stopped",
        waveId: "run-2:wave-0",
        title: "Cancelled Explorer",
        providerDriver: "gemini",
        providerInstanceId: "antigravity",
        phase: "interrupted",
        startedAtMs: T0_MS + 10_000,
        updatedAtMs: T0_MS + 12_000,
        completedAtMs: T0_MS + 12_000,
      }),
      "child-peer": makeTelemetry({
        key: "child-peer",
        subagentId: "sub-peer",
        owningThreadId: "thread-fleet",
        childThreadId: "child-peer",
        waveId: "run-2:wave-0",
        title: "Parallel Editor",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-4-6",
        phase: "tool_running",
        activeToolName: "edit_file",
        currentActivityLabel: "Updating auth middleware",
        workingSet: [{ path: "./src/auth.ts", op: "write", at: T0_MS + 14_000, source: "push" }],
        startedAtMs: T0_MS + 11_000,
        updatedAtMs: T0_MS + 15_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-fleet",
      shell: {
        ...useCockpitStore.getState().shell,
        projectsById: {
          "proj-1": {
            id: "proj-1",
            title: "Repo",
            workspaceRoot: "/repo",
            defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
            scripts: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-fleet",
        projection: makeBaseProjection("thread-fleet"),
      },
      subagentTelemetryByKey: telemetryByKey,
      selectThread,
      requestFocusNeedsYou,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-fleet" />);
    });

    // Header says Fleet; the approval surfaces inline on its row (no duplicate Attention banner).
    expect(container.querySelector("h2")?.textContent).toBe("Fleet");
    expect(container.querySelector('[data-fleet-attention-banner="true"]')).toBeNull();
    expect(
      container.querySelector('[data-fleet-agent-key="child-old-wait"]')?.textContent,
    ).toContain("Run schema push");

    // 3-tier metadata: compact tokens, tool count, WT badge, and same-file collision warning.
    const approverRow = container.querySelector('[data-fleet-agent-key="child-old-wait"]')!;
    expect(approverRow.textContent).toContain("18.4k tok");
    expect(approverRow.textContent).toContain("12 tools");
    expect(approverRow.textContent).toContain("WT");
    expect(approverRow.textContent).toContain("src/auth.ts also edited by Parallel Editor");

    // Row action menu exposes Open as full thread -> calls selectThread(childThreadId).
    const menuBtn = approverRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Card actions for Wave 1 Approver"]',
    )!;
    act(() => {
      menuBtn.click();
    });
    const openThreadItem = Array.from(
      approverRow.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open as full thread"));
    expect(openThreadItem).toBeDefined();
    act(() => {
      openThreadItem!.click();
    });
    expect(selectThread).toHaveBeenCalledWith("child-old-wait");

    // Thread details live in the header/inspector, so Fleet keeps no duplicate Details drawer.
    expect(container.querySelector('[data-fleet-details-drawer="true"]')).toBeNull();

    // Filter tablist roving focus: ArrowRight from All moves selection and focus to Attention, excluding stopped agents.
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const allTab = tabs[1]!;
    const attentionTab = tabs[2]!;
    act(() => {
      allTab.focus();
      allTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(attentionTab);
    expect(attentionTab.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Wave 1 Approver");
    expect(container.textContent).not.toContain("Cancelled Explorer");

    // Keyboard j moves focus into row trigger, and r triggers Review on operator-waiting agent.
    const aside = container.querySelector("aside")!;
    act(() => {
      aside.focus();
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    const focusedTrigger = document.activeElement as HTMLElement;
    expect(focusedTrigger.getAttribute("data-agent-key")).toBe("child-old-wait");
    act(() => {
      focusedTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "child-old-wait",
      requestId: "req-w1",
    });
  });

  it("LiveChildInspector renders sibling switcher, pinned child plan, clickable working set chips, collapsed brief, grouped tools in All tab, and More menu", async () => {
    const inspectSubagent = vi.fn();
    const selectThread = vi.fn();
    const openInEditor = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const longBrief = `${"Detailed specification line.\n".repeat(6)}${"x".repeat(220)}`;
    const briefItem = {
      type: "user_message" as const,
      id: "item-user-1",
      threadId: "child-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      messageId: "msg-brief",
      inputIntent: "turn_start" as const,
      text: longBrief,
      attachments: [],
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    };
    const makeCmd = (id: string, ordinal: number, title: string) => ({
      type: "command_execution" as const,
      id,
      threadId: "child-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      input: `echo ${ordinal}`,
      title,
      output: "ok",
      exitCode: 0,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
    });
    const cmd1 = makeCmd("cmd-1", 2, "Check lint");
    const cmd2 = makeCmd("cmd-2", 3, "Run tests");

    const childProjection = makeBaseProjection("child-1", {
      turnItems: [briefItem, cmd1, cmd2],
      visibleTurnItems: [briefItem, cmd1, cmd2].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: "child-1",
        sourceItemId: item.id,
        item,
      })),
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          title: "Seat One",
          phase: "completed",
          completedAtMs: T0_MS + 10_000,
          tokenUsage: { totalTokens: 9_200 },
          toolCallCount: 2,
          planProgress: {
            completed: 1,
            total: 2,
            currentStep: "Verify output",
            steps: [
              { text: "Inspect code", status: "completed" },
              { text: "Verify output", status: "running" },
            ],
          },
          workingSet: [{ path: "src/app.ts", op: "edit", at: T0_MS + 3_000, source: "push" }],
        }),
        "child-2": makeTelemetry({
          key: "child-2",
          subagentId: "sub-2",
          owningThreadId: "thread-1",
          childThreadId: "child-2",
          title: "Seat Two",
          phase: "thinking",
          startedAtMs: T0_MS + 1_000,
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      inspectSubagent,
      selectThread,
      openInEditor,
    });

    act(() => {
      root.render(<LiveChildInspector onBack={vi.fn()} backLabel="Fleet" />);
    });

    // Accurate Completed pill + token telemetry + compact Sibling switcher (1/2) in 2 header bars.
    expect(container.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe(
      "Completed",
    );
    expect(container.textContent).toContain("9.2k tok");
    const header = container.querySelector("aside > header")!;
    expect(header.children).toHaveLength(2);
    const switcher = header.querySelector('[data-inspector-sibling-switcher="true"]')!;
    expect(switcher.textContent).toBe("1/2");
    expect(header.querySelector('[role="tablist"]')).not.toBeNull();
    expect(header.querySelector('[data-inspector-status-pill="true"]')).not.toBeNull();
    // Plan and working set scroll inside the stream body instead of pinning extra header bars.
    const scroller = container.querySelector("[data-inspector-scroller]")!;
    expect(scroller.querySelector('[data-inspector-plan-bar="true"]')).not.toBeNull();
    expect(scroller.querySelector('[data-inspector-working-set="true"]')).not.toBeNull();
    expect(header.querySelector('[data-inspector-plan-bar="true"]')).toBeNull();

    // Long initial brief collapses behind "Brief · Show full prompt".
    expect(container.querySelector('[data-delegation-brief-card="true"]')?.textContent).toContain(
      "Brief · Show full prompt",
    );

    // Consecutive completed tool rows group into "Ran 2 actions" in All tab, ungrouped in Tools tab.
    expect(container.querySelector('[data-inspector-tool-group="true"]')?.textContent).toContain(
      "Ran 2 actions",
    );
    const toolsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => tab.textContent?.includes("Tools"),
    )!;
    act(() => {
      toolsTab.click();
    });
    expect(container.textContent).toContain("Check lint");
    expect(container.textContent).toContain("Run tests");

    // Pinned child plan expands checklist; Working set expands file chip and calls openInEditor.
    const planBarBtn = container.querySelector<HTMLButtonElement>(
      '[data-inspector-plan-bar="true"] button',
    )!;
    act(() => {
      planBarBtn.click();
    });
    expect(container.textContent).toContain("Inspect code");

    const wsBtn = container.querySelector<HTMLButtonElement>(
      '[data-inspector-working-set="true"] button',
    )!;
    act(() => {
      wsBtn.click();
    });
    const fileChip = findButtonByText(
      container.querySelector('[data-inspector-working-set="true"]')!,
      "src/app.ts",
    )!;
    act(() => {
      fileChip.click();
    });
    expect(openInEditor).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo/src/app.ts" }));

    // More menu exposes Open as full thread + Copy subagent ID.
    const moreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspector actions"]',
    )!;
    act(() => {
      moreBtn.click();
    });
    const openFullThread = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((btn) => (btn.textContent ?? "").includes("Open as full thread"))!;
    act(() => {
      openFullThread.click();
    });
    expect(selectThread).toHaveBeenCalledWith("child-1");

    // Pressing j on inspector cycles to next sibling.
    const aside = container.querySelector("aside")!;
    act(() => {
      aside.focus();
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "child-2", subagentId: "sub-2" }),
    );
  });

  it("LiveChildInspector wires tabs to a tabpanel, anchors Load earlier prepends, and stops following when an inline section expands", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const makeRow = (id: string, ordinal: number) => {
      const item = {
        type: "assistant_message" as const,
        id,
        threadId: "child-1",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        messageId: `msg-${id}`,
        text: `Reply ${id}`,
        streaming: false,
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
      } satisfies WireOrchestrationV2AssistantMessageTurnItem;
      return {
        position: ordinal,
        visibility: "local" as const,
        sourceThreadId: "child-1",
        sourceItemId: id,
        item,
      };
    };
    const projectionWith = (rows: ReadonlyArray<ReturnType<typeof makeRow>>) =>
      makeBaseProjection("child-1", {
        turnItems: rows.map((row) => row.item),
        visibleTurnItems: rows,
      });
    const initialRows = [makeRow("a-10", 10), makeRow("a-11", 11)];

    let currentScrollHeight = 300;
    let currentScrollTop = 0;
    const loadInspectedChildOlderHistory = vi.fn(async () => {
      await Promise.resolve();
      currentScrollHeight = 1450;
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          activeThread: {
            ...state.inspectedChild.activeThread,
            hasMoreHistory: false,
            projection: projectionWith([makeRow("a-8", 8), makeRow("a-9", 9), ...initialRows]),
          },
        },
      }));
    });

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      subagentTelemetryByKey: {
        "child-1": makeTelemetry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          planProgress: {
            completed: 1,
            total: 2,
            currentStep: "Verify output",
            steps: [
              { text: "Inspect code", status: "completed" },
              { text: "Verify output", status: "running" },
            ],
          },
        }),
      },
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-1",
          synchronized: true,
          hasMoreHistory: true,
          projection: projectionWith(initialRows),
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      loadInspectedChildOlderHistory,
    });

    try {
      act(() => {
        root.render(<LiveChildInspector onBack={vi.fn()} backLabel="Fleet" />);
      });

      const scroller = container.querySelector<HTMLDivElement>("[data-inspector-scroller]")!;
      const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      expect(scroller.getAttribute("role")).toBe("tabpanel");
      expect(scroller.id).not.toBe("");
      for (const tab of tabs) {
        expect(tab.getAttribute("aria-controls")).toBe(scroller.id);
      }
      expect(scroller.getAttribute("aria-labelledby")).toBe(tabs[0]!.id);
      act(() => tabs[1]!.click());
      expect(scroller.getAttribute("aria-labelledby")).toBe(tabs[1]!.id);
      act(() => tabs[0]!.click());

      Object.defineProperty(scroller, "scrollHeight", {
        get: () => currentScrollHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      Object.defineProperty(scroller, "scrollTop", {
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value;
        },
        configurable: true,
      });

      // Expanding the inline plan while following must not pin the expanded checklist out of view.
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-inspector-plan-bar="true"] button')!
          .click();
      });
      expect(container.textContent).toContain("Inspect code");
      currentScrollHeight = 900;
      act(() => resizeCallback!([], {} as ResizeObserver));
      expect(scroller.scrollTop).toBe(0);

      // Load earlier keeps the rows under the viewport in place after older rows land above them.
      act(() => {
        scroller.scrollTop = 120;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      const loadEarlier = findButtonByText(container, "Load earlier")!;
      await act(async () => {
        loadEarlier.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(loadInspectedChildOlderHistory).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Reply a-8");
      expect(scroller.scrollTop).toBe(120 + (1450 - 900));
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("CouncilCompare uses ephemeral wave compare seats without clobbering pins, caps to 1 column under 780px, hides B:M:m on non-review councils, and opens Inspector via Inspect", async () => {
    const inspectSubagent = vi.fn();

    const subagents = [
      makeSubagentRecord({
        id: "w1-a",
        threadId: "thread-ephemeral",
        title: "Research Alpha",
        result: "## Overview\nAlpha findings.\n\n## Risks\nRisk note A.",
      }),
      makeSubagentRecord({
        id: "w1-b",
        threadId: "thread-ephemeral",
        title: "Research Beta",
        result: "## Overview\nBeta findings.",
      }),
      makeSubagentRecord({
        id: "w2-a",
        threadId: "thread-ephemeral",
        title: "Pinned Seat",
        result: "## Overview\nPinned note.",
      }),
    ];

    useCockpitStore.setState({
      activeThreadId: "thread-ephemeral",
      pinnedCompareKeysByThreadId: { "thread-ephemeral": ["w2-a"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-ephemeral",
        projection: makeBaseProjection("thread-ephemeral", { subagents }),
      },
      inspectSubagent,
    });

    // openCompareWithKeys populates ephemeral compareSeatKeysByThreadId while keeping pins intact!
    act(() => {
      useCockpitStore.getState().openCompareWithKeys("thread-ephemeral", ["w1-a", "w1-b"]);
    });
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-ephemeral"]).toEqual([
      "w2-a",
    ]);

    Object.defineProperty(window, "innerWidth", {
      value: 960,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-ephemeral" />);
    });
    await flushMarkdownRender();

    // Displays ephemeral wave seats (w1-a, w1-b), hides B:M:m on non-review seats, and shows partial Jump all coverage (1/2).
    const openCols = Array.from(container.querySelectorAll("article[data-compare-column-key]")).map(
      (el) => el.getAttribute("data-compare-column-key"),
    );
    expect(openCols).toEqual(["w1-a", "w1-b"]);
    expect(container.querySelector('[data-seat-severity-counts="true"]')).toBeNull();
    expect(container.querySelector('[aria-label="Heading section sync"]')?.textContent).toContain(
      "Risks (1/2)",
    );

    // Narrow < 780px caps to 1 full-height column and seat strip switches visible seat.
    act(() => {
      Object.defineProperty(window, "innerWidth", {
        value: 640,
        configurable: true,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[data-compare-max-columns="1"]')).not.toBeNull();
    expect(container.querySelectorAll("article[data-compare-column-key]")).toHaveLength(1);

    const betaSeatBtn = container.querySelector<HTMLButtonElement>(
      'button[data-verdict-seat-key="w1-b"]',
    )!;
    act(() => {
      betaSeatBtn.click();
    });
    expect(
      container
        .querySelector("article[data-compare-column-key]")
        ?.getAttribute("data-compare-column-key"),
    ).toBe("w1-b");

    // Inspect button opens child in Inspector and closes Compare.
    const inspectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspect Research Beta"]',
    )!;
    act(() => {
      inspectBtn.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    expect(inspectSubagent).toHaveBeenCalledWith(expect.objectContaining({ key: "w1-b" }));
  });

  it("DelegationWaveCard caps expanded waves at 4 priority-sorted children, keeps inspected child visible, and toggles Show N more / Show fewer", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "done-1": makeTelemetry({
        key: "done-1",
        subagentId: "sub-done-1",
        owningThreadId: "thread-cap",
        childThreadId: "done-1",
        waveId: "run-1:wave-0",
        title: "Done First",
        phase: "completed",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 10_000,
        completedAtMs: T0_MS + 10_000,
      }),
      "done-2": makeTelemetry({
        key: "done-2",
        subagentId: "sub-done-2",
        owningThreadId: "thread-cap",
        childThreadId: "done-2",
        waveId: "run-1:wave-0",
        title: "Done Second",
        phase: "completed",
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 11_000,
        completedAtMs: T0_MS + 11_000,
      }),
      "failed-1": makeTelemetry({
        key: "failed-1",
        subagentId: "sub-failed-1",
        owningThreadId: "thread-cap",
        childThreadId: "failed-1",
        waveId: "run-1:wave-0",
        title: "Failed Seat",
        phase: "failed",
        failureSummary: "Exit 1",
        startedAtMs: T0_MS + 2_000,
        updatedAtMs: T0_MS + 12_000,
        completedAtMs: T0_MS + 12_000,
      }),
      "running-1": makeTelemetry({
        key: "running-1",
        subagentId: "sub-running-1",
        owningThreadId: "thread-cap",
        childThreadId: "running-1",
        waveId: "run-1:wave-0",
        title: "Active Worker",
        phase: "thinking",
        startedAtMs: T0_MS + 3_000,
        updatedAtMs: T0_MS + 13_000,
      }),
      "needs-1": makeTelemetry({
        key: "needs-1",
        subagentId: "sub-needs-1",
        owningThreadId: "thread-cap",
        childThreadId: "needs-1",
        waveId: "run-1:wave-0",
        title: "Approval Seat",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "needs-1",
            requestId: "req-cap-1",
            audience: "operator",
            summary: "Approve write",
            awaitingSinceMs: T0_MS + 14_000,
          },
        ],
        startedAtMs: T0_MS + 4_000,
        updatedAtMs: T0_MS + 14_000,
      }),
      "done-3": makeTelemetry({
        key: "done-3",
        subagentId: "sub-done-3",
        owningThreadId: "thread-cap",
        childThreadId: "done-3",
        waveId: "run-1:wave-0",
        title: "Done Third",
        phase: "completed",
        startedAtMs: T0_MS + 5_000,
        updatedAtMs: T0_MS + 15_000,
        completedAtMs: T0_MS + 15_000,
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-cap",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    act(() => {
      root.render(<DelegationWaveCard threadId="thread-cap" wave={wave} fleetVisible={false} />);
    });

    const visibleKeys = () =>
      Array.from(container.querySelectorAll("[data-wave-child-key]")).map((el) =>
        el.getAttribute("data-wave-child-key"),
      );

    expect(visibleKeys()).toEqual(["needs-1", "running-1", "failed-1", "done-1"]);
    const showMoreBtn = container.querySelector<HTMLButtonElement>('[data-wave-show-more="true"]');
    expect(showMoreBtn?.textContent).toBe("Show 2 more");
    expect(showMoreBtn?.getAttribute("aria-expanded")).toBe("false");

    // Inspecting a hidden child includes it in the visible slice and decrements hidden count.
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: {
          ...state.inspectedChild,
          target: {
            key: "done-3",
            owningThreadId: "thread-cap",
            subagentId: "sub-done-3",
            childThreadId: "done-3",
            origin: "app_owned",
          },
        },
      }));
    });
    expect(visibleKeys()).toEqual(["needs-1", "running-1", "failed-1", "done-1", "done-3"]);
    expect(container.querySelector('[data-wave-show-more="true"]')?.textContent).toBe(
      "Show 1 more",
    );

    // Clear inspected target, then expand via "Show 2 more" and collapse via "Show fewer".
    act(() => {
      useCockpitStore.setState((state) => ({
        inspectedChild: { ...state.inspectedChild, target: null },
      }));
    });
    const expandBtn = container.querySelector<HTMLButtonElement>('[data-wave-show-more="true"]')!;
    expect(expandBtn.textContent).toBe("Show 2 more");
    act(() => {
      expandBtn.click();
    });
    expect(visibleKeys()).toEqual([
      "needs-1",
      "running-1",
      "failed-1",
      "done-1",
      "done-2",
      "done-3",
    ]);
    expect(expandBtn.textContent).toBe("Show fewer");
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      expandBtn.click();
    });
    expect(visibleKeys()).toEqual(["needs-1", "running-1", "failed-1", "done-1"]);
    expect(expandBtn.textContent).toBe("Show 2 more");
  });

  it("CouncilCompare renders amber working-set overlap banner when visible seats edit the same file and hides it when overlap disappears", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "seat-a": makeTelemetry({
        key: "seat-a",
        subagentId: "seat-a",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Codex Auth",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "tool_running",
        workingSet: [
          { path: "src/auth.ts", op: "edit", at: T0_MS + 1_000, source: "push" },
          { path: "src/shared.ts", op: "read", at: T0_MS + 1_500, source: "push" },
        ],
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 2_000,
      }),
      "seat-b": makeTelemetry({
        key: "seat-b",
        subagentId: "seat-b",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Claude Auth",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "tool_running",
        workingSet: [
          { path: "./src/auth.ts", op: "write", at: T0_MS + 2_000, source: "push" },
          { path: "src/shared.ts", op: "write", at: T0_MS + 2_500, source: "push" },
        ],
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 3_000,
      }),
      "seat-c": makeTelemetry({
        key: "seat-c",
        subagentId: "seat-c",
        owningThreadId: "thread-overlap",
        waveId: "run-1:wave-0",
        title: "Gemini Docs",
        providerDriver: "antigravity",
        providerInstanceId: "antigravity",
        phase: "tool_running",
        workingSet: [{ path: "README.md", op: "edit", at: T0_MS + 3_000, source: "push" }],
        startedAtMs: T0_MS + 2_000,
        updatedAtMs: T0_MS + 4_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-overlap",
      compareOpen: true,
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-overlap",
        projection: makeBaseProjection("thread-overlap"),
      },
    });

    Object.defineProperty(window, "innerWidth", {
      value: 1100,
      configurable: true,
      writable: true,
    });
    act(() => {
      root.render(<CouncilCompare threadId="thread-overlap" />);
    });
    await flushMarkdownRender();

    const collisionBanner = container.querySelector('[data-compare-working-set-collisions="true"]');
    expect(collisionBanner).not.toBeNull();
    const authChip = collisionBanner?.querySelector('[data-compare-collision-path="src/auth.ts"]');
    expect(authChip?.textContent).toContain("src/auth.ts");
    expect(authChip?.textContent).toContain("Codex Auth");
    expect(authChip?.textContent).toContain("Claude Auth");
    expect(collisionBanner?.textContent).not.toContain("src/shared.ts");
    expect(collisionBanner?.textContent).not.toContain("README.md");

    // Track A scrollbar hardening classes on Compare strips & columns.
    expect(container.querySelector('[aria-label="Verdict strip"]')?.className).toContain(
      "overflow-y-hidden",
    );
    expect(container.querySelector("[data-compare-scroll-key]")?.className).toContain(
      "overflow-x-hidden",
    );

    // Hiding Claude Auth leaves only 1 visible editor on src/auth.ts -> banner disappears.
    const hideClaudeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide Claude Auth column"]',
    )!;
    act(() => {
      hideClaudeBtn.click();
    });
    expect(container.querySelector('[data-compare-working-set-collisions="true"]')).toBeNull();
  });

  it("FleetRail Attention filter tab and count maintain parity with W3 shell pendingOperatorActions", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-shell-secret": makeTelemetry({
        key: "child-shell-secret",
        subagentId: "sub-shell-secret",
        owningThreadId: "thread-w3",
        childThreadId: "child-shell-secret",
        waveId: "run-1:wave-0",
        title: "Secret Requester",
        phase: "thinking",
        pendingActions: [],
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
      }),
      "child-parent-ask": makeTelemetry({
        key: "child-parent-ask",
        subagentId: "sub-parent-ask",
        owningThreadId: "thread-w3",
        childThreadId: "child-parent-ask",
        waveId: "run-1:wave-0",
        title: "Parent Asker",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "child-parent-ask",
            requestId: "req-parent-1",
            audience: "parent",
            summary: "Clarify parent scope",
            awaitingSinceMs: T0_MS + 1_500,
          },
        ],
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 2_000,
      }),
      "child-failed-w3": makeTelemetry({
        key: "child-failed-w3",
        subagentId: "sub-failed-w3",
        owningThreadId: "thread-w3",
        childThreadId: "child-failed-w3",
        waveId: "run-1:wave-0",
        title: "Failed Worker",
        phase: "failed",
        failureSummary: "Build error",
        startedAtMs: T0_MS + 2_000,
        updatedAtMs: T0_MS + 3_000,
        completedAtMs: T0_MS + 3_000,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "child-shell-secret": makeThreadShell("child-shell-secret", {
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          {
            id: "secret-req-1",
            kind: "secret",
            summary: "Provide deploy token",
            createdAt: T0,
          },
        ],
      }),
      "child-parent-ask": makeThreadShell("child-parent-ask", {
        pendingRuntimeRequest: {
          id: "req-parent-1",
          kind: "user_input",
          createdAt: T0,
        },
        pendingOperatorActionCount: 0,
        pendingOperatorActions: [],
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-w3",
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: shellThreadsById,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-w3",
        projection: makeBaseProjection("thread-w3"),
      },
      subagentTelemetryByKey: telemetryByKey,
    });

    act(() => {
      root.render(<FleetRail threadId="thread-w3" />);
    });

    // Row Review action, wave header, and Attention tab count all include W3 shell secret action.
    const hasReviewButton = (key: string) =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(`[data-fleet-agent-key="${key}"] button`),
      ).some((btn) => btn.textContent?.trim() === "Review");
    expect(
      container.querySelector('[data-fleet-agent-key="child-shell-secret"]')?.textContent,
    ).toContain("Provide deploy token");
    expect(hasReviewButton("child-shell-secret")).toBe(true);
    expect(hasReviewButton("child-parent-ask")).toBe(false);
    expect(container.textContent).toContain("1 needs you");

    const attentionTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.includes("Attention"));
    expect(attentionTab?.textContent).toContain("2");

    act(() => {
      attentionTab!.click();
    });

    const visibleKeys = Array.from(container.querySelectorAll("[data-fleet-agent-key]")).map((el) =>
      el.getAttribute("data-fleet-agent-key"),
    );
    expect(visibleKeys).toEqual(["child-shell-secret", "child-failed-w3"]);
  });

  it("suppresses quiet stall pill on blocked agents (needs_you, asked_parent, waiting_children) while keeping it on active unblocked agents", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 180_000);

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "agent-healthy": makeTelemetry({
        key: "agent-healthy",
        subagentId: "sub-healthy",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-healthy",
        waveId: "run-1:wave-0",
        title: "Healthy Thinker",
        phase: "thinking",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS,
      }),
      "agent-needs-you": makeTelemetry({
        key: "agent-needs-you",
        subagentId: "sub-needs-you",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-needs-you",
        waveId: "run-1:wave-0",
        title: "Blocked Approval",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "agent-needs-you",
            requestId: "req-q-1",
            audience: "operator",
            summary: "Approve shell command",
            awaitingSinceMs: T0_MS,
          },
        ],
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS,
      }),
      "agent-asked-parent": makeTelemetry({
        key: "agent-asked-parent",
        subagentId: "sub-asked-parent",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-asked-parent",
        waveId: "run-1:wave-0",
        title: "Blocked Parent Question",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "question",
            targetThreadId: "agent-asked-parent",
            requestId: "req-q-parent",
            audience: "parent",
            summary: "Waiting on coordinator",
            awaitingSinceMs: T0_MS,
          },
        ],
        startedAtMs: T0_MS + 2_000,
        updatedAtMs: T0_MS,
      }),
      "agent-waiting-children": makeTelemetry({
        key: "agent-waiting-children",
        subagentId: "sub-waiting-children",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-waiting-children",
        waveId: "run-1:wave-0",
        title: "Blocked Coordinator Child",
        phase: "thinking",
        startedAtMs: T0_MS + 3_000,
        updatedAtMs: T0_MS,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "agent-waiting-children": makeThreadShell("agent-waiting-children", {
        blockedOnThreadWait: true,
        activeSubagentCount: 2,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-quiet",
      shell: {
        ...useCockpitStore.getState().shell,
        threadsById: shellThreadsById,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-quiet",
        projection: makeBaseProjection("thread-quiet"),
      },
      subagentTelemetryByKey: telemetryByKey,
    });

    // Verify FleetRail quiet pill suppression.
    act(() => {
      root.render(<FleetRail threadId="thread-quiet" />);
    });
    expect(
      container.querySelector('[data-fleet-agent-key="agent-healthy"]')?.textContent,
    ).toContain("quiet 3m");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-needs-you"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-asked-parent"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-fleet-agent-key="agent-waiting-children"]')?.textContent,
    ).not.toContain("quiet");

    // Verify DelegationWaveCard quiet pill suppression.
    const agents = selectFleetAgentsForThread({
      threadId: "thread-quiet",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all", shellThreadsById)[0]!;
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-quiet" wave={wave} fleetVisible={false} />);
    });
    expect(container.querySelector('[data-wave-child-key="agent-healthy"]')?.textContent).toContain(
      "quiet 3m",
    );
    expect(
      container.querySelector('[data-wave-child-key="agent-needs-you"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-wave-child-key="agent-asked-parent"]')?.textContent,
    ).not.toContain("quiet");
    expect(
      container.querySelector('[data-wave-child-key="agent-waiting-children"]')?.textContent,
    ).not.toContain("quiet");
  });

  it("renders AgentPortrait cleanly across FleetRail, DelegationWaveCard, LiveChildInspector, and CouncilCompare in offline fallback and online ready states", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-p1": makeTelemetry({
        key: "child-p1",
        subagentId: "sub-p1",
        owningThreadId: "thread-portraits",
        childThreadId: "child-p1",
        waveId: "run-1:wave-0",
        title: "Portrait Codex",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        effort: "high",
        phase: "thinking",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
      }),
      "child-p2": makeTelemetry({
        key: "child-p2",
        subagentId: "sub-p2",
        owningThreadId: "thread-portraits",
        childThreadId: "child-p2",
        waveId: "run-1:wave-0",
        title: "Portrait Claude",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-4-6",
        effort: "max",
        phase: "completed",
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 2_000,
        completedAtMs: T0_MS + 2_000,
      }),
    };

    const childProjection = makeBaseProjection("child-p1", {
      runs: [makeActiveRun("child-p1", "run-p1")],
    });

    const agents = selectFleetAgentsForThread({
      threadId: "thread-portraits",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    useCockpitStore.setState({
      activeThreadId: "thread-portraits",
      compareOpen: true,
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-portraits",
        projection: makeBaseProjection("thread-portraits"),
      },
      inspectedChild: {
        target: {
          key: "child-p1",
          owningThreadId: "thread-portraits",
          subagentId: "sub-p1",
          childThreadId: "child-p1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-p1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    const renderAllFourSurfaces = () => {
      act(() => {
        root.render(
          <div>
            <div data-surface="fleet">
              <FleetRail threadId="thread-portraits" />
            </div>
            <div data-surface="wave">
              <DelegationWaveCard threadId="thread-portraits" wave={wave} fleetVisible={false} />
            </div>
            <div data-surface="inspector">
              <LiveChildInspector />
            </div>
            <div data-surface="compare">
              <CouncilCompare threadId="thread-portraits" />
            </div>
          </div>,
        );
      });
    };

    // 1. Offline status -> every surface falls back cleanly to ProviderIcon with zero <img>.
    useCockpitStore.getState().setShowClaudeVillePortraits(true);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));

    renderAllFourSurfaces();
    await flushMicrotasks();

    for (const surface of ["fleet", "wave", "inspector", "compare"]) {
      const scope = container.querySelector(`[data-surface="${surface}"]`)!;
      const portraits = Array.from(scope.querySelectorAll("[data-agent-portrait]"));
      // The inspector shows only the inspected child's portrait; siblings use the compact prev/next switcher.
      expect(portraits.length).toBeGreaterThanOrEqual(surface === "inspector" ? 1 : 2);
      expect(portraits.every((el) => el.getAttribute("data-agent-portrait") === "fallback")).toBe(
        true,
      );
      expect(scope.querySelector("svg[data-provider-icon]")).not.toBeNull();
      expect(scope.querySelector("img")).toBeNull();
    }

    // Verify Track A scrollbar hardening classes on LiveChildInspector & FleetRail.
    const inspectorScope = container.querySelector('[data-surface="inspector"]')!;
    const steerTextarea = inspectorScope.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(steerTextarea.className).toContain("min-w-0");
    expect(steerTextarea.className).toContain("overflow-x-hidden");
    expect(steerTextarea.className).toContain("overflow-y-auto");
    expect(steerTextarea.className).toContain("break-words");
    expect(inspectorScope.querySelector("[data-inspector-scroller]")?.className).toContain(
      "overflow-x-hidden",
    );
    // Sibling switcher is a compact prev/next control inside the topbar (no scrolling chip strip).
    const siblingSwitcher = inspectorScope.querySelector(
      '[data-inspector-sibling-switcher="true"]',
    );
    expect(siblingSwitcher?.closest("header")).not.toBeNull();
    expect(siblingSwitcher?.querySelector(".overflow-x-auto")).toBeNull();

    // 2. Online status -> preloads portrait URLs and transitions cleanly to data-agent-portrait="ready".
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    resetClaudeVillePortraitCacheForTest();
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v9" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    renderAllFourSurfaces();
    await flushMicrotasks();

    const preloadImages = Array.from(container.querySelectorAll<HTMLImageElement>("img.hidden"));
    expect(preloadImages.length).toBeGreaterThanOrEqual(10);
    expect(
      preloadImages.every((img) =>
        (img.getAttribute("src") ?? "").includes("/api/claudeville/portrait?"),
      ),
    ).toBe(true);
    expect(preloadImages.every((img) => (img.getAttribute("src") ?? "").includes("v=v9"))).toBe(
      true,
    );

    act(() => {
      for (const img of preloadImages) {
        img.dispatchEvent(new Event("load"));
      }
    });

    for (const surface of ["fleet", "wave", "inspector", "compare"]) {
      const scope = container.querySelector(`[data-surface="${surface}"]`)!;
      const portraits = Array.from(scope.querySelectorAll("[data-agent-portrait]"));
      expect(portraits.length).toBeGreaterThanOrEqual(surface === "inspector" ? 1 : 2);
      expect(portraits.every((el) => el.getAttribute("data-agent-portrait") === "ready")).toBe(
        true,
      );
      const visibleImgs = Array.from(scope.querySelectorAll<HTMLImageElement>("img"));
      expect(visibleImgs.length).toBe(portraits.length);
      expect(
        visibleImgs.every(
          (img) => img.style.imageRendering === "auto" || img.style.imageRendering === "pixelated",
        ),
      ).toBe(true);
    }
  });

  it("detects completed-seat working-set overlaps in CouncilCompare, aligns skipped-step counts in LiveChildInspector, and routes DelegationWaveCard Review for W3 shell-only secret actions to NeedsYouTray", async () => {
    const requestFocusNeedsYou = vi.fn();
    const inspectSubagent = vi.fn();
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "done-a": makeTelemetry({
        key: "done-a",
        subagentId: "done-a",
        owningThreadId: "thread-council-done",
        childThreadId: "done-a",
        waveId: "run-1:wave-0",
        title: "Seat One",
        phase: "completed",
        workingSet: [{ path: "src/shared.ts", op: "edit", at: T0_MS + 1_000, source: "push" }],
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 2_000,
        completedAtMs: T0_MS + 2_000,
      }),
      "done-b": makeTelemetry({
        key: "done-b",
        subagentId: "done-b",
        owningThreadId: "thread-council-done",
        childThreadId: "done-b",
        waveId: "run-1:wave-0",
        title: "Seat Two",
        phase: "completed",
        workingSet: [{ path: "src/shared.ts", op: "write", at: T0_MS + 1_500, source: "push" }],
        startedAtMs: T0_MS + 500,
        updatedAtMs: T0_MS + 3_000,
        completedAtMs: T0_MS + 3_000,
      }),
      "secret-child": makeTelemetry({
        key: "secret-child",
        subagentId: "secret-child",
        owningThreadId: "thread-council-done",
        childThreadId: "secret-child",
        waveId: "run-2:wave-0",
        title: "Deployer",
        phase: "thinking",
        pendingActions: [],
        startedAtMs: T0_MS + 4_000,
        updatedAtMs: T0_MS + 5_000,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "thread-council-done": makeThreadShell("thread-council-done"),
      "secret-child": makeThreadShell("secret-child", {
        lineage: {
          parentThreadId: "thread-council-done",
          relationshipToParent: "subagent",
          rootThreadId: "thread-council-done",
        },
        pendingRuntimeRequest: null,
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          {
            id: "secret-item-1",
            kind: "secret",
            summary: "Enter API key",
            createdAt: T0,
          },
        ],
      }),
    };

    const childPlanProjection = makeBaseProjection("done-a", {
      plans: [
        {
          id: "plan-skipped",
          kind: "todo_list",
          threadId: "done-a",
          runId: "run-child-1",
          nodeId: "node-1",
          status: "active",
          steps: [
            { id: "s1", text: "Step one", status: "completed" },
            { id: "s2", text: "Step two", status: "skipped" },
            { id: "s3", text: "Step three", status: "pending" },
          ],
        },
      ],
    });

    useCockpitStore.setState({
      activeThreadId: "thread-council-done",
      compareOpen: true,
      pinnedCompareKeysByThreadId: { "thread-council-done": ["done-a", "done-b"] },
      shell: {
        ...useCockpitStore.getState().shell,
        synchronized: true,
        threadsById: shellThreadsById,
      },
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-council-done",
        projection: makeBaseProjection("thread-council-done"),
      },
      inspectedChild: {
        target: {
          key: "done-a",
          owningThreadId: "thread-council-done",
          subagentId: "done-a",
          childThreadId: "done-a",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "done-a",
          synchronized: true,
          projection: childPlanProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      requestFocusNeedsYou,
      inspectSubagent,
    });

    // 1. CouncilCompare shows working-set overlap banner even when both overlapping seats are completed.
    act(() => {
      root.render(<CouncilCompare threadId="thread-council-done" />);
    });
    await flushMarkdownRender();
    const banner = container.querySelector('[data-compare-working-set-collisions="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("src/shared.ts");

    // 2. LiveChildInspector pinned plan counts skipped steps alongside completed (2/3).
    act(() => {
      root.render(<LiveChildInspector />);
    });
    expect(container.textContent).toContain("2/3");

    // 3. DelegationWaveCard Review button routes W3 shell-only secret request to NeedsYouTray (not inspectSubagent).
    const agents = selectFleetAgentsForThread({
      threadId: "thread-council-done",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const secretWave = groupFleetAgentsByWave(agents, "all", shellThreadsById).find(
      (w) => w.waveId === "run-2:wave-0",
    )!;
    expect(secretWave.needsYouCount).toBe(1);
    act(() => {
      root.render(
        <DelegationWaveCard
          threadId="thread-council-done"
          wave={secretWave}
          fleetVisible={false}
        />,
      );
    });
    const reviewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();
    act(() => {
      reviewBtn!.click();
    });
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "secret-child",
      requestId: "secret-item-1",
    });
    expect(inspectSubagent).not.toHaveBeenCalled();
  });
});

// Compile-time guard verifying FleetAgentEntry remains compatible with exported component props.
export type _Stage3FleetTypeCheck = FleetAgentEntry;

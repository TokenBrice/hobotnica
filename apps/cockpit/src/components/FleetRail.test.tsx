import type {
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireSubagentTelemetryEntry,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { FleetRail } from "./FleetRail.tsx";
import { groupFleetAgentsByWave, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import {
  T0 as FIXTURE_T0,
  T0_MS as FIXTURE_T0_MS,
  findButtonByText,
  makeActiveRun,
  makeChildShell,
  makeCodexProjection,
  makeFleetTelemetry,
  useCockpitTestRoot,
  makeTelemetryEntry,
  setWindowWidth,
  makeProjection as baseMakeProjection,
} from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-wave-header";
const WAVE_ID = "run-3:wave-0";

function makeTelemetry(key: string, overrides: Partial<WireSubagentTelemetryEntry>) {
  const entry: WireSubagentTelemetryEntry = {
    key,
    subagentId: key,
    owningThreadId: THREAD_ID,
    parentThreadId: THREAD_ID,
    childThreadId: null,
    origin: "app_owned",
    waveId: WAVE_ID,
    role: "reviewer",
    title: `Seat ${key}`,
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-6.2-astra",
    nativeSessionId: null,
    cwd: "/repo",
    projectName: "Repo",
    phase: "completed",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 60_000,
    completedAtMs: T0_MS + 60_000,
    ...overrides,
  };
  return entry;
}

function makeProjection(): WireOrchestrationV2ThreadProjection {
  const run: WireOrchestrationV2Run = {
    id: "run-3",
    threadId: THREAD_ID,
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
  return baseMakeProjection(
    THREAD_ID,
    { runs: [run] },
    {
      title: "Wave header thread",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
      branch: "main",
      worktreePath: "/repo",
    },
  );
}

describe("FleetRail wave header layout", () => {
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
    resetClaudeVillePortraitCacheForTest();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
  });

  it("keeps multi-count status text clipped inside the toggle, away from the timer, with hover/focus actions in a zero-width overlay", async () => {
    const stopSubagentWave = vi.fn().mockResolvedValue({ stopped: ["a1"], failed: [] });
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      a1: makeTelemetry("a1", { phase: "thinking", completedAtMs: null }),
    };
    for (const key of ["d1", "d2", "d3", "d4", "d5"]) {
      telemetryByKey[key] = makeTelemetry(key, {});
    }

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeProjection(),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
      stopSubagentWave,
    });

    act(() => {
      root.render(<FleetRail threadId={THREAD_ID} />);
    });

    const section = container.querySelector(`section[data-wave-id="${WAVE_ID}"]`)!;
    expect(section).not.toBeNull();
    const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const headerRow = toggle.parentElement!;
    expect(headerRow.className).toContain("group/wave");
    expect(headerRow.className).toContain("relative");
    expect(toggle.className).toContain("overflow-hidden");
    expect(toggle.className).toContain("min-w-0");

    const counts = toggle.querySelector<HTMLElement>("[data-wave-counts]")!;
    expect(counts.textContent).toContain("1 active");
    expect(counts.textContent).toContain("5 done");
    expect(counts.getAttribute("title")).toBe("1 active · 5 done");
    expect(counts.className).toContain("min-w-0");
    expect(counts.className).toContain("overflow-hidden");
    expect(counts.className).toContain("whitespace-nowrap");
    expect(counts.className).not.toContain("shrink-0");

    // ElapsedTimer is the toggle's in-flow sibling, never inside the clipped count strip.
    const timer = toggle.nextElementSibling as HTMLElement;
    expect(timer.tagName).toBe("SPAN");
    expect(timer.className).toContain("shrink-0");
    expect(toggle.contains(timer)).toBe(false);

    // Compare + Stop Wave live in an absolute overlay that takes 0 px of row width at rest.
    const actions = headerRow.querySelector<HTMLElement>("[data-wave-actions]")!;
    expect(actions).not.toBeNull();
    expect(headerRow.lastElementChild).toBe(actions);
    for (const token of [
      "absolute",
      "inset-y-0",
      "pointer-events-none",
      "opacity-0",
      "bg-[var(--surface-rail)]",
      "group-hover/wave:opacity-100",
      "group-hover/wave:pointer-events-auto",
      "group-focus-within/wave:opacity-100",
      "group-focus-within/wave:pointer-events-auto",
    ]) {
      expect(actions.className.split(/\s+/u)).toContain(token);
    }
    expect(actions.className).not.toContain("backdrop");

    const compareButton = actions.querySelector<HTMLButtonElement>(
      'button[aria-label^="Compare "]',
    );
    const stopWaveButton = Array.from(actions.querySelectorAll("button")).find((btn) =>
      (btn.textContent ?? "").includes("Stop Wave"),
    );
    expect(compareButton).not.toBeNull();
    expect(stopWaveButton).toBeDefined();
    for (const button of [compareButton!, stopWaveButton!]) {
      expect(button.className).not.toContain("opacity-0");
      expect(button.tabIndex).toBe(0);
    }

    // Keyboard reachability: both actions accept focus and click.
    act(() => {
      compareButton!.focus();
    });
    expect(document.activeElement).toBe(compareButton);
    expect(actions.matches(":focus-within")).toBe(true);
    act(() => {
      compareButton!.click();
    });
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    expect(useCockpitStore.getState().compareSeatKeysByThreadId[THREAD_ID]?.toSorted()).toEqual([
      "a1",
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
    ]);

    act(() => {
      stopWaveButton!.focus();
    });
    expect(document.activeElement).toBe(stopWaveButton);
    await act(async () => {
      stopWaveButton!.click();
      await Promise.resolve();
    });
    expect(stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["a1"]);
  });

  it("windows a 60-seat wave to 16 rows until Show more, keeping the inspected seat mounted", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {};
    for (let index = 0; index < 60; index++) {
      const key = `seat-${String(index).padStart(2, "0")}`;
      telemetryByKey[key] = makeTelemetry(key, {
        phase: "thinking",
        completedAtMs: null,
        startedAtMs: T0_MS + index,
      });
    }
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeProjection(),
      },
      subagentTelemetryByKey: telemetryByKey,
      threadSubagentsByThreadId: {
        [THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
    });

    act(() => {
      root.render(<FleetRail threadId={THREAD_ID} />);
    });

    const section = container.querySelector(`section[data-wave-id="${WAVE_ID}"]`)!;
    const rows = () => section.querySelectorAll("[data-fleet-agent-key]");
    expect(rows()).toHaveLength(16);
    const toggle = Array.from(section.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").startsWith("Show "),
    )!;
    expect(toggle.textContent).toBe("Show 44 more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      toggle.click();
    });
    expect(rows()).toHaveLength(60);
    expect(toggle.textContent).toBe("Show fewer");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const lastKey = section
      .querySelectorAll("[data-fleet-agent-key]")[59]!
      .getAttribute("data-fleet-agent-key")!;
    act(() => {
      useCockpitStore.setState({
        inspectedChild: {
          ...useCockpitStore.getState().inspectedChild,
          target: {
            key: lastKey,
            owningThreadId: THREAD_ID,
            subagentId: lastKey,
            childThreadId: null,
            origin: "app_owned",
          },
        },
      });
    });
    act(() => {
      toggle.click();
    });
    expect(rows()).toHaveLength(17);
    expect(section.querySelector(`[data-fleet-agent-key="${lastKey}"]`)).not.toBeNull();
  });
});

describe("FleetRail waves, filters, and attention", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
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
      "child-1": makeFleetTelemetry({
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
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 5_000,
        completedAtMs: FIXTURE_T0_MS + 5_000,
      }),
      "child-2a": makeFleetTelemetry({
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
            awaitingSinceMs: FIXTURE_T0_MS + 12_000,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 10_000,
        updatedAtMs: FIXTURE_T0_MS + 15_000,
      }),
      "sub-2b": makeFleetTelemetry({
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
        startedAtMs: FIXTURE_T0_MS + 11_000,
        updatedAtMs: FIXTURE_T0_MS + 16_000,
      }),
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeCodexProjection("thread-1", {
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
            createdAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-empty",
        projection: makeCodexProjection("thread-empty", {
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
              createdAt: FIXTURE_T0,
              updatedAt: FIXTURE_T0,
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
          checkedAt: FIXTURE_T0,
          auth: { status: "authenticated" },
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: FIXTURE_T0,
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

  it("FleetRail drops duplicate Attention banner and Details drawer, excludes stopped agents from Attention filter, surfaces collisions + Open as full thread, and handles roving tabs + j/k/r keys", () => {
    const selectThread = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-old-wait": makeFleetTelemetry({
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
        workingSet: [
          { path: "src/auth.ts", op: "edit", at: FIXTURE_T0_MS + 1_000, source: "push" },
        ],
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: "child-old-wait",
            requestId: "req-w1",
            audience: "operator",
            summary: "Run schema push",
            awaitingSinceMs: FIXTURE_T0_MS + 1_000,
          },
        ],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "child-stopped": makeFleetTelemetry({
        key: "child-stopped",
        subagentId: "sub-stopped",
        owningThreadId: "thread-fleet",
        childThreadId: "child-stopped",
        waveId: "run-2:wave-0",
        title: "Cancelled Explorer",
        providerDriver: "gemini",
        providerInstanceId: "antigravity",
        phase: "interrupted",
        startedAtMs: FIXTURE_T0_MS + 10_000,
        updatedAtMs: FIXTURE_T0_MS + 12_000,
        completedAtMs: FIXTURE_T0_MS + 12_000,
      }),
      "child-peer": makeFleetTelemetry({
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
        workingSet: [
          { path: "./src/auth.ts", op: "write", at: FIXTURE_T0_MS + 14_000, source: "push" },
        ],
        startedAtMs: FIXTURE_T0_MS + 11_000,
        updatedAtMs: FIXTURE_T0_MS + 15_000,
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
            createdAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
          },
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-fleet",
        projection: makeCodexProjection("thread-fleet"),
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

  it("FleetRail Attention filter tab and count maintain parity with W3 shell pendingOperatorActions", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-shell-secret": makeFleetTelemetry({
        key: "child-shell-secret",
        subagentId: "sub-shell-secret",
        owningThreadId: "thread-w3",
        childThreadId: "child-shell-secret",
        waveId: "run-1:wave-0",
        title: "Secret Requester",
        phase: "thinking",
        pendingActions: [],
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS + 1_000,
      }),
      "child-parent-ask": makeFleetTelemetry({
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
            awaitingSinceMs: FIXTURE_T0_MS + 1_500,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 1_000,
        updatedAtMs: FIXTURE_T0_MS + 2_000,
      }),
      "child-failed-w3": makeFleetTelemetry({
        key: "child-failed-w3",
        subagentId: "sub-failed-w3",
        owningThreadId: "thread-w3",
        childThreadId: "child-failed-w3",
        waveId: "run-1:wave-0",
        title: "Failed Worker",
        phase: "failed",
        failureSummary: "Build error",
        startedAtMs: FIXTURE_T0_MS + 2_000,
        updatedAtMs: FIXTURE_T0_MS + 3_000,
        completedAtMs: FIXTURE_T0_MS + 3_000,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "child-shell-secret": makeChildShell("child-shell-secret", {
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          {
            id: "secret-req-1",
            kind: "secret",
            summary: "Provide deploy token",
            createdAt: FIXTURE_T0,
          },
        ],
      }),
      "child-parent-ask": makeChildShell("child-parent-ask", {
        pendingRuntimeRequest: {
          id: "req-parent-1",
          kind: "user_input",
          createdAt: FIXTURE_T0,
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
        projection: makeCodexProjection("thread-w3"),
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
    vi.setSystemTime(FIXTURE_T0_MS + 180_000);

    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "agent-healthy": makeFleetTelemetry({
        key: "agent-healthy",
        subagentId: "sub-healthy",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-healthy",
        waveId: "run-1:wave-0",
        title: "Healthy Thinker",
        phase: "thinking",
        startedAtMs: FIXTURE_T0_MS,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-needs-you": makeFleetTelemetry({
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
            awaitingSinceMs: FIXTURE_T0_MS,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 1_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-asked-parent": makeFleetTelemetry({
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
            awaitingSinceMs: FIXTURE_T0_MS,
          },
        ],
        startedAtMs: FIXTURE_T0_MS + 2_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
      "agent-waiting-children": makeFleetTelemetry({
        key: "agent-waiting-children",
        subagentId: "sub-waiting-children",
        owningThreadId: "thread-quiet",
        childThreadId: "agent-waiting-children",
        waveId: "run-1:wave-0",
        title: "Blocked Coordinator Child",
        phase: "thinking",
        startedAtMs: FIXTURE_T0_MS + 3_000,
        updatedAtMs: FIXTURE_T0_MS,
      }),
    };

    const shellThreadsById: Record<string, WireOrchestrationV2ThreadShell> = {
      "agent-waiting-children": makeChildShell("agent-waiting-children", {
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
        projection: makeCodexProjection("thread-quiet"),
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
});

describe("FleetRail overlay Review", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("FleetRail Review closes Fleet overlay in <=980px mode even when requestFocusNeedsYou is mocked", () => {
    const threadId = "thread-fleet-mocked";
    const setFleetRailOpen = vi.fn();
    const requestFocusNeedsYou = vi.fn();

    setWindowWidth(900);
    useCockpitStore.setState({
      activeThreadId: threadId,
      subagentTelemetryByKey: {
        "child-1": makeTelemetryEntry({
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: threadId,
          childThreadId: "child-1",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "child-1",
              requestId: "req-mock-1",
              audience: "operator",
              summary: "Approve",
              awaitingSinceMs: FIXTURE_T0_MS,
            },
          ],
        }),
      },
      setFleetRailOpen,
      requestFocusNeedsYou,
    });

    act(() => {
      root.render(<FleetRail threadId={threadId} />);
    });

    const reviewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();

    act(() => {
      reviewBtn!.click();
    });

    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, false);
    expect(requestFocusNeedsYou).toHaveBeenCalledWith({
      childKey: "child-1",
      requestId: "req-mock-1",
    });
    expect(setFleetRailOpen.mock.invocationCallOrder[0]).toBeLessThan(
      requestFocusNeedsYou.mock.invocationCallOrder[0]!,
    );
  });
});

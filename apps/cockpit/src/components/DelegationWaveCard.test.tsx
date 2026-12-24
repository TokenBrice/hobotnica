import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireSubagentTelemetryEntry,
  WireRunLedgerRollup,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { getElapsedTimerListenerCountForTest } from "../state/elapsedTimer.ts";
import {
  groupFleetAgentsByWave,
  selectFleetAgentsForThread,
  selectThreadFleet,
} from "../state/fleetReducer.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { makeChildShell } from "../testUtils/cockpitDataFixtures.ts";
import {
  T0,
  T0_MS,
  findButtonByText,
  makeFleetTelemetry,
  useCockpitTestRoot,
  PARENT_THREAD_ID,
  PARENT_WAVE_ID,
  makeParentProjection,
  makeSeatTelemetry,
} from "../testUtils/cockpitFixtures.ts";
import type { Root } from "react-dom/client";
import { applyThreadStreamItem, createInitialActiveThreadState } from "../state/threadSync.ts";

describe("DelegationWaveCard anchors and tool details", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("DelegationWaveCard defaults to a compact anchor while Fleet is visible, exposes Focus in Fleet, and persists user expand/collapse overrides", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-a": makeFleetTelemetry({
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
      "child-b": makeFleetTelemetry({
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
    expect(container.textContent).toContain("1 running");
    expect(container.textContent).toContain("1 needs you");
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
    const rows = container.querySelectorAll<HTMLButtonElement>("[data-wave-inspect]");
    act(() => {
      rows[0]!.focus();
      rows[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[1]);
    act(() => {
      rows[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(rows[0]);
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

  it.each([true, false])("ignores unrelated updates with Fleet visible = %s", (fleetVisible) => {
    const seat = makeSeatTelemetry("alpha", { phase: "thinking", completedAtMs: null });
    const projection = makeParentProjection({}, { worktreePath: "/repo" });
    useCockpitStore.setState({
      activeThread: { ...createInitialActiveThreadState(), threadId: PARENT_THREAD_ID, projection },
      subagentTelemetryByKey: { alpha: seat },
    });
    const [wave] = groupFleetAgentsByWave(
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID),
    );
    const commit = vi.fn();
    act(() => {
      root.render(
        <Profiler id="wave" onRender={commit}>
          <DelegationWaveCard
            threadId={PARENT_THREAD_ID}
            wave={wave!}
            fleetVisible={fleetVisible}
          />
        </Profiler>,
      );
    });
    commit.mockClear();
    for (let i = 0; i < 10; i++) {
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: { ...projection, waveRunLedgers: {} },
          },
          subagentTelemetryByKey: {
            alpha: seat,
            other: makeSeatTelemetry("other", {
              owningThreadId: "other",
              latestSnippet: String(i),
            }),
          },
        })),
      );
    }
    expect(commit).not.toHaveBeenCalled();
    if (!fleetVisible) {
      act(() =>
        useCockpitStore.setState({ subagentTelemetryByKey: { alpha: { ...seat, cwd: "/other" } } }),
      );
      expect(commit).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("WT");
    }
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
      "child-a": makeFleetTelemetry({
        key: "child-a",
        subagentId: "sub-a",
        owningThreadId: "thread-1",
        childThreadId: "child-a",
        waveId: "run-1:wave-0",
        title: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
      }),
      "child-b": makeFleetTelemetry({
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

  it("DelegationWaveCard defaults completed waves collapsed with frozen timer, caps avatar cluster at 6 +N, and toggles W4 planProgress checklist", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 600_000);

    const completedTelemetry: Record<string, WireSubagentTelemetryEntry> = {};
    for (let idx = 1; idx <= 8; idx += 1) {
      completedTelemetry[`done-${idx}`] = makeFleetTelemetry({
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

    // Cleanly completed wave defaults collapsed to a compact header with frozen 1m 42s timer and +2 avatar overflow.
    expect(container.querySelector('[data-wave-expanded="false"]')).not.toBeNull();
    expect(container.querySelector('[data-wave-avatar-overflow="true"]')?.textContent).toBe("+2");
    expect(container.textContent).toContain("8 done");
    expect(container.textContent).toContain("1m 42s");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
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

  it("DelegationWaveCard caps expanded waves at 4 priority-sorted children, keeps inspected child visible, and toggles Show N more / Show fewer", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "done-1": makeFleetTelemetry({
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
      "done-2": makeFleetTelemetry({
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
      "failed-1": makeFleetTelemetry({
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
      "running-1": makeFleetTelemetry({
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
      "needs-1": makeFleetTelemetry({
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
      "done-3": makeFleetTelemetry({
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

    expect(visibleKeys()).toEqual(["needs-1", "failed-1", "running-1", "done-1"]);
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
    expect(visibleKeys()).toEqual(["needs-1", "failed-1", "running-1", "done-1", "done-3"]);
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
      "failed-1",
      "running-1",
      "done-1",
      "done-2",
      "done-3",
    ]);
    expect(expandBtn.textContent).toBe("Show fewer");
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      expandBtn.click();
    });
    expect(visibleKeys()).toEqual(["needs-1", "failed-1", "running-1", "done-1"]);
    expect(expandBtn.textContent).toBe("Show 2 more");
  });
});

describe("live run-ledger frames", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("re-renders DelegationWaveCard when a run-ledger frame lands after the snapshot", () => {
    const ledger = (runs: number): WireRunLedgerRollup => ({
      runs,
      wallMs: 60_000,
      turnCount: null,
      inputTokens: 1_000,
      cachedInputTokens: null,
      outputTokens: 0,
      usageStatus: "complete",
      pausedCount: 0,
      ackRuns: 0,
    });
    useCockpitStore.setState({
      activeThreadId: PARENT_THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: PARENT_THREAD_ID,
        lastSequence: 42,
        projection: makeParentProjection({ waveRunLedgers: { [PARENT_WAVE_ID]: ledger(1) } }),
      },
      subagentTelemetryByKey: { done: makeSeatTelemetry("done") },
    });
    const [wave] = groupFleetAgentsByWave(
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID),
    );
    act(() => {
      root.render(
        <DelegationWaveCard threadId={PARENT_THREAD_ID} wave={wave!} fleetVisible={false} />,
      );
    });
    expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
      "1 run · 1m 00s · 1.0k tok",
    );

    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: applyThreadStreamItem(state.activeThread, PARENT_THREAD_ID, {
          kind: "run-ledger",
          runLedger: ledger(3),
          waveRunLedgers: { [PARENT_WAVE_ID]: ledger(2) },
        }),
      }));
    });
    expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
      "2 runs · 1m 00s · 1.0k tok",
    );
    const { activeThread } = useCockpitStore.getState();
    expect(activeThread.lastSequence).toBe(42);
    expect(activeThread.projection?.runLedger?.runs).toBe(3);
  });
});

describe("DelegationWaveCard HUD frame and laser bars", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  function renderLiveWave(
    lastTurnActivityAtMs: number,
    efforts?: { readonly alpha?: string; readonly beta?: string },
  ) {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-a": makeFleetTelemetry({
        key: "child-a",
        subagentId: "sub-a",
        owningThreadId: "thread-1",
        childThreadId: "child-a",
        title: "Seat Alpha",
        providerDriver: "codex",
        providerInstanceId: "codex",
        ...(efforts?.alpha ? { effort: efforts.alpha } : {}),
        phase: "thinking",
        planProgress: { completed: 1, total: 4, currentStep: "Audit guards" },
        tokenUsage: { totalTokens: 12_000 },
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
      }),
      "child-b": makeFleetTelemetry({
        key: "child-b",
        subagentId: "sub-b",
        owningThreadId: "thread-1",
        childThreadId: "child-b",
        title: "Seat Beta",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        ...(efforts?.beta ? { effort: efforts.beta } : {}),
        phase: "tool_running",
        activeToolName: "grep",
        tokenUsage: { inputTokens: 3_000, outputTokens: 500 },
        lastTurnActivityAtMs,
        startedAtMs: T0_MS + 30_000,
        updatedAtMs: T0_MS + 31_000,
      }),
    };
    const agents = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;
    useCockpitStore.setState({
      neuralTapeBySeatKey: {
        "child-a": [
          { kind: "read", intensity: 0.4, atMs: T0_MS },
          { kind: "tool", intensity: 0.9, atMs: T0_MS + 1_000 },
        ],
      },
    });
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={false} />);
    });
  }

  const laser = (key: string) =>
    container.querySelector<HTMLElement>(`[data-wave-child-key="${key}"] [data-agent-laser]`);
  const stamp = (key: string) =>
    container.querySelector<HTMLElement>(`[data-wave-child-key="${key}"] [data-agent-stamp]`);

  it("frames a live council wave, totals its tokens, and draws plan and elapsed lasers per seat", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS + 60_000);
    renderLiveWave(T0_MS + 50_000);

    const card = container.querySelector<HTMLElement>("[data-delegation-wave-id]")!;
    expect(card.className).toContain("hud-rim-dual");
    expect(card.getAttribute("data-wave-framed")).toBe("true");
    const head = container.querySelector<HTMLElement>("[data-wave-hud-head]")!;
    expect(container.querySelector("button[aria-expanded]")?.closest("[data-wave-hud-head]")).toBe(
      head,
    );
    expect(head.querySelector(".hud-wave-head-title")?.textContent).toBe("Wave 1");
    expect(head.querySelector("[data-wave-token-total]")?.textContent).toBe("15.5k tok");

    const planLaser = laser("child-a")!;
    expect(planLaser.getAttribute("data-agent-laser")).toBe("plan");
    expect(planLaser.getAttribute("data-tone")).toBe("default");
    const planSeg = planLaser.querySelector<HTMLElement>(".hud-laser-seg")!;
    expect(planSeg.style.getPropertyValue("--hud-seg-start")).toBe("0%");
    expect(planSeg.style.getPropertyValue("--hud-seg-size")).toBe("25%");
    expect(container.textContent).toContain("1/4");

    const elapsedLaser = laser("child-b")!;
    expect(elapsedLaser.getAttribute("data-agent-laser")).toBe("elapsed");
    const elapsedSeg = elapsedLaser.querySelector<HTMLElement>(".hud-laser-seg")!;
    expect(elapsedSeg.style.getPropertyValue("--hud-seg-start")).toContain("var(--wave-duration)");
    expect(elapsedSeg.style.getPropertyValue("--hud-seg-size")).toContain("calc(100% - ");

    expect(stamp("child-a")?.textContent).toBe("THINKING");
    expect(stamp("child-b")?.textContent).toBe("TOOL_RUN");
    expect(stamp("child-b")?.getAttribute("data-tone")).toBe("cyan");
    expect(
      container.querySelector('[data-wave-child-key="child-b"] [data-provider-bar="claude"]')
        ?.className,
    ).toBe("hud-provider-rail");
    expect(
      container
        .querySelector('[data-wave-child-key="child-a"] [data-agent-telemetry] svg')
        ?.getAttribute("aria-label"),
    ).toBe("Seat Alpha activity");

    // A tool seat gets the shared 15-minute quiet budget so long test runs do not falsely flatline,
    // firing once from a single timer at the crossing rather than ticking.
    act(() => {
      vi.advanceTimersByTime(15 * 60_000 - 10_000 - 1);
    });
    expect(stamp("child-b")?.textContent).toBe("TOOL_RUN");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(stamp("child-b")?.textContent).toBe("FLATLINE");
    expect(stamp("child-b")?.getAttribute("data-tone")).toBe("fail");
    expect(laser("child-b")?.getAttribute("data-tone")).toBe("fail");
    expect(stamp("child-a")?.textContent).toBe("THINKING");
    vi.useRealTimers();
  });

  it("flatlines unexplained thinking silence at 5 minutes and spares seats waiting on background work", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS + 60_000);
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-think": makeFleetTelemetry({
        key: "child-think",
        subagentId: "sub-think",
        owningThreadId: "thread-1",
        childThreadId: "child-think",
        title: "Seat Think",
        providerDriver: "codex",
        providerInstanceId: "codex",
        phase: "thinking",
        lastTurnActivityAtMs: T0_MS + 60_000,
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 60_000,
      }),
      "child-bg": makeFleetTelemetry({
        key: "child-bg",
        subagentId: "sub-bg",
        owningThreadId: "thread-1",
        childThreadId: "child-bg",
        title: "Seat Background",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        phase: "thinking",
        lastTurnActivityAtMs: T0_MS + 60_000,
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 60_000,
      }),
    };
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          "child-bg": makeChildShell("child-bg", {
            pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1" }],
          }),
        },
      },
    }));
    const agents = selectFleetAgentsForThread({
      threadId: "thread-1",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;
    act(() => {
      root.render(<DelegationWaveCard threadId="thread-1" wave={wave} fleetVisible={false} />);
    });

    act(() => {
      vi.advanceTimersByTime(5 * 60_000 - 1);
    });
    expect(stamp("child-think")?.textContent).toBe("THINKING");
    expect(stamp("child-bg")?.textContent).toBe("THINKING");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(stamp("child-think")?.textContent).toBe("FLATLINE");
    expect(stamp("child-bg")?.textContent).toBe("THINKING");

    act(() => {
      vi.advanceTimersByTime(20 * 60_000);
    });
    expect(stamp("child-bg")?.textContent).toBe("THINKING");
    vi.useRealTimers();
  });

  it("switches a mounted wave to Serbian and back without touching seat data or stamp codes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS + 60_000);
    const head = () =>
      container.querySelector("[data-wave-hud-head] .hud-wave-head-title")?.textContent;
    const alphaTitle = () =>
      container.querySelector<HTMLElement>('[data-wave-child-key="child-a"] [data-wave-inspect]')
        ?.title;
    const betaTitle = () =>
      container.querySelector<HTMLElement>('[data-wave-child-key="child-b"] [data-wave-inspect]')
        ?.title;
    try {
      renderLiveWave(T0_MS + 50_000, { alpha: "xhigh", beta: "persistent" });
      expect(head()).toBe("Wave 1");
      expect(alphaTitle()).toContain("gpt-6.2-astra · xhigh");
      expect(betaTitle()).toContain("gpt-6.2-astra · persistent");

      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(head()).toBe("Талас 1");
      expect(container.textContent).toContain("2 у току");
      expect(stamp("child-a")?.getAttribute("data-agent-stamp")).toBe("THINKING");
      expect(stamp("child-a")?.textContent).toBe("РАЗМИШЉА");
      expect(stamp("child-b")?.getAttribute("data-agent-stamp")).toBe("TOOL_RUN");
      expect(stamp("child-b")?.textContent).toBe("АЛАТ");
      expect(alphaTitle()).toContain("gpt-6.2-astra · Врло високо");
      expect(betaTitle()).toContain("Seat Beta");
      expect(betaTitle()).toContain("gpt-6.2-astra · Истрајно");
      expect(betaTitle()).toContain("Претражује датотеке");
      expect(container.textContent).toContain("Audit guards");
      expect(
        container
          .querySelector('[data-wave-child-key="child-a"] [data-agent-telemetry] svg')
          ?.getAttribute("aria-label"),
      ).toBe("Активност: Seat Alpha");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
      vi.useRealTimers();
    }
    expect(head()).toBe("Wave 1");
    expect(stamp("child-b")?.textContent).toBe("TOOL_RUN");
    expect(alphaTitle()).toContain("gpt-6.2-astra · xhigh");
    expect(betaTitle()).toContain("gpt-6.2-astra · persistent");
    expect(betaTitle()).toContain("Searching files");
  });

  it("shows live tool activity on running seats and an inline expandable verdict peek on completed seats", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "seat-live": makeFleetTelemetry({
        key: "seat-live",
        subagentId: "sub-live",
        owningThreadId: "thread-peek",
        childThreadId: "seat-live",
        waveId: "run-1:wave-0",
        role: "review",
        title: "Live Auditor",
        phase: "tool_running",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 15_000,
        activeToolName: "run_command",
        currentActivityLabel: "Running vp test run",
      }),
      "seat-done": makeFleetTelemetry({
        key: "seat-done",
        subagentId: "sub-done",
        owningThreadId: "thread-peek",
        childThreadId: "seat-done",
        waveId: "run-1:wave-0",
        role: "review",
        title: "Done Reviewer",
        phase: "completed",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 30_000,
        completedAtMs: T0_MS + 30_000,
      }),
    };

    const agents = selectFleetAgentsForThread({
      threadId: "thread-peek",
      telemetryByKey,
      summaries: [
        {
          subagentId: "sub-done",
          threadId: "thread-peek",
          childThreadId: "seat-done",
          waveId: "run-1:wave-0",
          role: "review",
          title: "Done Reviewer",
          status: "completed",
          phase: "completed",
          resultPreview:
            "Found 2 narrow-pane diff wrap issues and proposed CSS fixes.\nLine 2 verifies sticky code headers stay anchored cleanly across three panes.",
          startedAtMs: T0_MS,
          updatedAtMs: T0_MS + 30_000,
          completedAtMs: T0_MS + 30_000,
        } as unknown as Parameters<typeof selectFleetAgentsForThread>[0]["summaries"][number],
      ],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    act(() => {
      root.render(<DelegationWaveCard threadId="thread-peek" wave={wave} fleetVisible={false} />);
    });

    const liveActivity = container.querySelector("[data-wave-live-activity]");
    expect(liveActivity?.textContent).toContain("Running vp test run");

    const peekSpan = container.querySelector("[data-wave-verdict-peek]");
    expect(peekSpan?.textContent).toContain("Found 2 narrow-pane diff wrap issues");
    expect(peekSpan?.classList.contains("wave-peek-box")).toBe(false);

    const expandPeekBtn = container.querySelector<HTMLButtonElement>(
      '[data-wave-child-key="seat-done"] .wave-row-detail button[aria-expanded]',
    );
    expect(expandPeekBtn).not.toBeNull();
    expect(expandPeekBtn?.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      expandPeekBtn!.click();
    });
    expect(expandPeekBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".wave-peek-box")?.textContent).toContain(
      "Line 2 verifies sticky code headers",
    );
  });

  it("renders admission-waiting seats as QUEUED after running seats without flatlining", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS + 60_000);
    try {
      const agents = selectFleetAgentsForThread({
        threadId: "thread-queue",
        telemetryByKey: {
          "seat-queued": makeFleetTelemetry({
            key: "seat-queued",
            subagentId: "sub-queued",
            owningThreadId: "thread-queue",
            childThreadId: "seat-queued",
            waveId: "run-1:wave-0",
            seatIndex: 0,
            title: "Queued Seat",
            phase: "starting",
            awaitingAdmission: true,
            startedAtMs: T0_MS,
            updatedAtMs: T0_MS,
            lastTurnActivityAtMs: T0_MS,
          }),
          "seat-running": makeFleetTelemetry({
            key: "seat-running",
            subagentId: "sub-running",
            owningThreadId: "thread-queue",
            childThreadId: "seat-running",
            waveId: "run-1:wave-0",
            seatIndex: 1,
            title: "Running Seat",
            phase: "thinking",
            startedAtMs: T0_MS,
            updatedAtMs: T0_MS + 10_000,
          }),
        },
        summaries: [],
        projection: null,
      });
      const wave = groupFleetAgentsByWave(agents, "all")[0]!;

      act(() => {
        root.render(
          <DelegationWaveCard threadId="thread-queue" wave={wave} fleetVisible={false} />,
        );
      });

      const headText = container.querySelector("[data-wave-hud-head]")?.textContent ?? "";
      expect(headText).toContain("1 running");
      expect(headText).toContain("1 queued");

      const rowKeys = [...container.querySelectorAll("[data-wave-child-key]")].map((el) =>
        el.getAttribute("data-wave-child-key"),
      );
      expect(rowKeys).toEqual(["seat-running", "seat-queued"]);

      const queuedStamp = container.querySelector(
        '[data-wave-child-key="seat-queued"] [data-agent-stamp]',
      );
      expect(queuedStamp?.textContent).toBe("QUEUED");
      expect(queuedStamp?.getAttribute("data-tone")).toBe("muted");
      expect(
        container.querySelector('[data-wave-child-key="seat-queued"] [data-agent-laser]'),
      ).toBeNull();

      act(() => {
        vi.advanceTimersByTime(180_000);
      });
      expect(queuedStamp?.textContent).toBe("QUEUED");
    } finally {
      vi.useRealTimers();
    }
  });
});

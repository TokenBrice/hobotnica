import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import type { Root } from "react-dom/client";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { App } from "../../App.tsx";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { Timeline } from "../Timeline.tsx";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  T0,
  makeClaudeProvider,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  setWindowWidth,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";

describe("Synaptic Ghost 2.0 5-lens OS shell integration", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  function seedWorkspace() {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject({ id: "proj-1", title: "Hobotnica" }) },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Refactor wave scheduler",
          activeSubagentCount: 2,
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            {
              id: "req-1",
              kind: "approval",
              summary: "Run vp test run",
              createdAt: T0,
            },
          ],
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
        }),
      },
    };
    const providers: ReadonlyArray<WireProviderStatus> = [
      makeClaudeProvider({
        displayName: "Claude",
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              kind: "session",
              id: "session",
              label: "5h",
              usedPercent: 22,
            },
          ],
        },
      }),
    ];
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry(
        {
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          title: "Architect",
          providerDriver: "claudeAgent",
        },
        1_700_000_000_000,
      ),
      "child-2": makeTelemetryEntry(
        {
          key: "child-2",
          subagentId: "sub-2",
          owningThreadId: "thread-1",
          childThreadId: "child-2",
          title: "UI Audit",
          providerDriver: "antigravity",
        },
        1_700_000_005_000,
      ),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      providers,
      shell,
      globalNeedsYouCount: 1,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      subagentTelemetryByKey,
      fleetOpenByThreadId: { "thread-1": true },
    });
  }

  async function preloadLenses() {
    await Promise.all([
      import("./ConstellationView.tsx"),
      import("./CouncilLensPicker.tsx"),
      import("./SynapseExecutionStage.tsx"),
      import("./AttentionTriageView.tsx"),
      import("./NeuralGridView.tsx"),
      import("../CouncilCompare.tsx"),
      import("./CouncilVerdictMatrix.tsx"),
      import("../ChatPane.tsx"),
      import("../NavRail.tsx"),
      import("../NeedsYouTray.tsx"),
      import("./SynapticPlanStrip.tsx"),
      import("../FleetRail.tsx"),
      import("../LiveChildInspector.tsx"),
    ]);
  }

  async function renderApp() {
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }

  async function settle(run: () => void) {
    await act(async () => {
      run();
      await vi.dynamicImportSettled();
    });
  }

  const pressKey = (init: KeyboardEventInit) =>
    window.dispatchEvent(new KeyboardEvent("keydown", { cancelable: true, ...init }));

  it("navigates across all 5 Synaptic OS lenses via dock clicks, Alt+Shift+1..5, and Escape", async () => {
    await Promise.all([
      import("./ConstellationView.tsx"),
      import("./SynapseExecutionStage.tsx"),
      import("./AttentionTriageView.tsx"),
      import("./NeuralGridView.tsx"),
      import("../CouncilCompare.tsx"),
      import("./CouncilVerdictMatrix.tsx"),
      import("../ChatPane.tsx"),
      import("../NavRail.tsx"),
      import("../NeedsYouTray.tsx"),
      import("./SynapticPlanStrip.tsx"),
      import("../ProjectSwitcher.tsx"),
    ]);
    seedWorkspace();

    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    // Synapse fuses the stream header into the 44px topbar beside the brand and Needs You pill.
    const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]');
    expect(topbar?.className).toContain("h-11");
    expect(topbar?.getAttribute("data-fused-stream")).toBe("true");
    expect(topbar?.textContent).toContain("Хоботница");
    expect(topbar?.textContent).toContain("1 NEEDS YOU");
    const fused = topbar?.querySelector('[data-fused-stream-header="true"]');
    expect(fused?.getAttribute("aria-label")).toBe("Mission controls");
    expect(fused?.querySelector('button[aria-label^="Thread title:"]')).not.toBeNull();
    expect(fused?.querySelector('button[aria-label="Toggle Fleet Rail (Ctrl+D)"]')).not.toBeNull();
    expect(container.querySelector("main header")).toBeNull();

    // Topbar keeps runtime health in the popover without quota bars while the stream owns the bar.
    expect(topbar?.querySelector('[data-slot="synaptic-quota-chips"]')).toBeNull();
    expect(topbar?.textContent).not.toContain("Ctrl+E");
    const runtimeTrigger = topbar!.querySelector<HTMLButtonElement>(
      '[data-slot="synaptic-runtime-trigger"]',
    )!;
    await settle(() => runtimeTrigger.click());
    const runtimePopover = topbar!.querySelector('[role="dialog"][aria-label="Runtime status"]');
    expect(runtimePopover?.textContent).toContain("LOCAL RUNTIME");
    expect(runtimePopover?.textContent).toContain("Open Neural Grid");
    expect(runtimePopover?.textContent).not.toContain("78%");
    expect(runtimePopover?.querySelector('[data-slot="quota-micro-bars"]')).toBeNull();
    await settle(() => pressKey({ key: "Escape" }));
    expect(topbar!.querySelector('[aria-label="Runtime status"]')).toBeNull();
    expect(document.activeElement).toBe(runtimeTrigger);

    // Inline Synapse Execution Stage is active for the multi-seat thread.
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();

    // Alt+Shift+1 opens Constellation spatial mission control.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit1",
          key: "!",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("constellation");
    expect(container.querySelector('[data-synaptic-lens="constellation"]')).not.toBeNull();

    // Alt+Shift+3 opens Council Arena defaulting to Spatial Argument Observatory.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit3",
          key: "#",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("council");
    expect(useCockpitStore.getState().compareOpen).toBe(true);
    const observatoryToggle = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Observatory",
    );
    expect(observatoryToggle?.getAttribute("aria-pressed")).toBe("true");

    await settle(() => container.querySelector<HTMLButtonElement>("[data-fan-trigger]")!.click());
    expect(container.querySelector('[data-fan-item="council"]')?.getAttribute("aria-current")).toBe(
      "page",
    );
    const triageDockBtn = container.querySelector<HTMLButtonElement>('[data-lens-button="triage"]');
    expect(triageDockBtn).not.toBeNull();
    await act(async () => {
      triageDockBtn?.click();
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    expect(container.querySelector('[aria-label="Priority queue"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Deep context stage"]')).not.toBeNull();

    // Alt+Shift+5 opens Neural Grid.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit5",
          key: "%",
          altKey: true,
          shiftKey: true,
          cancelable: true,
        }),
      );
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("grid");
    expect(container.textContent).toContain("LOCAL RUNTIME GUARD");

    // Pressing Escape returns cleanly to Synapse.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });

  it("keeps Fleet and Inspector drawers inside Synapse and lands Inspect from other lenses in Synapse", async () => {
    await preloadLenses();
    setWindowWidth(900);
    seedWorkspace();
    await renderApp();

    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();

    await settle(() => useCockpitStore.getState().setActiveLens("constellation"));
    expect(container.querySelector("[data-right-panel-overlay]")).toBeNull();
    expect(container.querySelector("[data-synaptic-lens]")?.hasAttribute("inert")).toBe(false);

    await settle(() => useCockpitStore.getState().setActiveLens("triage"));
    await settle(() =>
      useCockpitStore.getState().inspectSubagent({
        key: "child-1",
        owningThreadId: "thread-1",
        subagentId: "sub-1",
        childThreadId: "child-1",
        origin: "app_owned",
      }),
    );
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().compareOpen).toBe(false);
  });

  it("opens Fleet from another lens even when an inspector was covering the conversation", async () => {
    await preloadLenses();
    setWindowWidth(900);
    seedWorkspace();
    await renderApp();
    await settle(() => {
      const state = useCockpitStore.getState();
      state.inspectSubagent({
        key: "child-1",
        owningThreadId: "thread-1",
        subagentId: "sub-1",
        childThreadId: "child-1",
        origin: "app_owned",
      });
      state.setHalfTileMode("inspect");
    });
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).not.toBeNull();
    await settle(() => useCockpitStore.getState().setActiveLens("grid"));
    await settle(() => pressKey({ altKey: true, key: "3", code: "Digit3" }));
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).toBeNull();
  });

  it("falls back to the drawer instead of clipping the inline Stage below 1200px with inline nav", async () => {
    await preloadLenses();
    setWindowWidth(1100);
    seedWorkspace();
    await renderApp();

    const grid = () => container.querySelector<HTMLElement>("[data-spatial-preset]");
    expect(container.querySelector("[data-synapse-execution-stage]")).toBeNull();
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();
    expect(grid()?.style.gridTemplateColumns).toBe("224px minmax(0, 1fr)");

    await settle(() => pressKey({ key: "Escape" }));
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(false);

    await settle(() => {
      useCockpitStore.getState().setFleetRailOpen("thread-1", true);
      setWindowWidth(1440);
    });
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    expect(container.querySelector("[data-right-panel-overlay]")).toBeNull();
    expect(grid()?.style.gridTemplateColumns).toBe(
      "224px minmax(480px, 1fr) clamp(380px, calc(25vw + 80px), 640px)",
    );

    // The header Fleet toggle closes the whole Stage (Fleet and Inspector) in one action.
    await settle(() =>
      useCockpitStore.getState().inspectSubagent({
        key: "child-1",
        owningThreadId: "thread-1",
        subagentId: "sub-1",
        childThreadId: "child-1",
        origin: "app_owned",
      }),
    );
    const fleetToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Ctrl+D)"]',
    );
    await settle(() => fleetToggle?.click());
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    expect(container.querySelector("[data-synapse-execution-stage]")).toBeNull();
  });

  it("derives one shell posture that re-tints the root, the document, and the dock crest together", async () => {
    await preloadLenses();
    seedWorkspace();
    await renderApp();

    const shellRoot = () => container.querySelector<HTMLElement>("[data-synaptic-lens]");
    const crest = () =>
      container.querySelector<SVGElement>('[data-slot="synaptic-dock"] svg[data-posture]');
    expect(shellRoot()?.dataset.posture).toBe("hazard");
    expect(document.documentElement.dataset.posture).toBe("hazard");
    expect(crest()?.getAttribute("data-posture")).toBe("hazard");

    // Approvals cleared: live seats keep the shell in working posture.
    await settle(() => useCockpitStore.setState({ globalNeedsYouCount: 0 }));
    expect(shellRoot()?.dataset.posture).toBe("working");
    expect(document.documentElement.dataset.posture).toBe("working");
    expect(crest()?.getAttribute("data-posture")).toBe("working");

    // Two live seats writing one path in the same checkout escalate to collision.
    const { subagentTelemetryByKey } = useCockpitStore.getState();
    const write = {
      path: "src/scheduler.ts",
      op: "edit" as const,
      at: 1_700_000_009_000,
      source: "push" as const,
    };
    await settle(() =>
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "child-1": { ...subagentTelemetryByKey["child-1"]!, cwd: "/repo", workingSet: [write] },
          "child-2": { ...subagentTelemetryByKey["child-2"]!, cwd: "/repo", workingSet: [write] },
        },
      }),
    );
    expect(shellRoot()?.dataset.posture).toBe("collision");
    expect(document.documentElement.dataset.posture).toBe("collision");
    expect(crest()?.getAttribute("data-posture")).toBe("collision");

    await settle(() => root.render(<></>));
    expect(document.documentElement.dataset.posture).toBeUndefined();
  });

  it("keeps the 990px half-tile stream spacious and swaps the closed Stage for a compact live monitor", async () => {
    await preloadLenses();
    setWindowWidth(990);
    seedWorkspace();
    useCockpitStore.setState({
      fleetOpenByThreadId: {},
      subagentTelemetryByKey: {
        ...useCockpitStore.getState().subagentTelemetryByKey,
        "child-1": {
          ...useCockpitStore.getState().subagentTelemetryByKey["child-1"]!,
          phase: "tool_running",
          activeToolName: "vp test run",
        },
      },
    });
    await renderApp();

    const grid = container.querySelector<HTMLElement>("[data-spatial-preset]");
    expect(grid?.getAttribute("data-half-tile")).toBe("true");
    expect(grid?.style.gridTemplateColumns).toBe("minmax(0, 1fr)");

    // The compact topbar folds the host into its runtime trigger and still fuses the stream.
    const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]');
    expect(topbar?.getAttribute("data-compact")).toBe("true");
    expect(topbar?.getAttribute("data-fused-stream")).toBe("true");
    expect(
      topbar?.querySelector('[data-slot="synaptic-runtime-trigger"]')?.textContent?.trim(),
    ).toBe("");
    expect(topbar?.textContent).not.toContain("Хоботница");

    const monitor = container.querySelector<HTMLElement>('[data-compact-live-monitor="true"]');
    expect(monitor).not.toBeNull();
    expect(monitor?.textContent).toContain("2 LIVE SEATS");
    const pills = Array.from(monitor!.querySelectorAll<HTMLElement>(".hud-monitor-pill"));
    expect(pills.map((pill) => pill.getAttribute("data-phase"))).toEqual([
      "tool_running",
      "thinking",
    ]);
    expect(pills[0]?.textContent).toContain("vp test run");
    expect(pills[1]?.textContent).toContain("thinking");

    await settle(() =>
      monitor!.querySelector<HTMLButtonElement>('button[aria-label="Open Synapse Stage"]')!.click(),
    );
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(true);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();
    expect(container.querySelector('[data-compact-live-monitor="true"]')).toBeNull();

    // Closing the drawer brings the monitor back; the wide inline Stage replaces it at 1440px.
    await settle(() => pressKey({ key: "Escape" }));
    expect(container.querySelector('[data-compact-live-monitor="true"]')).not.toBeNull();
    await settle(() => {
      useCockpitStore.getState().setFleetRailOpen("thread-1", true);
      setWindowWidth(1440);
    });
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    expect(container.querySelector('[data-compact-live-monitor="true"]')).toBeNull();
  });

  it("switches between the 990px Stage drawer and the nav overlay without stacking modals", async () => {
    await preloadLenses();
    setWindowWidth(990);
    seedWorkspace();
    // Hydration leaves Fleet unset below the inline Stage width.
    useCockpitStore.setState({ fleetOpenByThreadId: {} });
    await renderApp();

    const monitor = () => container.querySelector('[data-compact-live-monitor="true"]');
    const fleetDrawer = () => container.querySelector('[data-right-panel-overlay="fleet"]');
    const navOverlay = () => container.querySelector('[data-nav-overlay="true"]');
    const modalCount = () => document.querySelectorAll('[aria-modal="true"]').length;
    const altDigit = (digit: number) =>
      settle(() => pressKey({ code: `Digit${digit}`, key: String(digit), altKey: true }));
    expect(monitor()).not.toBeNull();
    expect(fleetDrawer()).toBeNull();

    await settle(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Open Synapse Stage"]')!
        .click(),
    );
    expect(fleetDrawer()).not.toBeNull();
    expect(modalCount()).toBe(1);

    await altDigit(1);
    expect(navOverlay()).not.toBeNull();
    expect(fleetDrawer()).toBeNull();
    expect(modalCount()).toBe(1);

    await settle(() => pressKey({ key: "Escape" }));
    expect(navOverlay()).toBeNull();
    expect(fleetDrawer()).toBeNull();
    expect(monitor()).not.toBeNull();

    // The reverse switch: Alt+3 from the nav overlay replaces it with the Stage drawer.
    await altDigit(1);
    await altDigit(3);
    expect(navOverlay()).toBeNull();
    expect(fleetDrawer()).not.toBeNull();
    expect(modalCount()).toBe(1);

    await settle(() => pressKey({ key: "Escape" }));
    expect(fleetDrawer()).toBeNull();
    expect(monitor()).not.toBeNull();
  });

  it("keeps an older selected wave's seats across Alt+C, inspecting a seat, and returning to Council", async () => {
    await preloadLenses();
    seedWorkspace();
    const seat = (key: string, waveId: string, startedAtMs: number) =>
      makeTelemetryEntry(
        {
          key,
          subagentId: key,
          owningThreadId: "thread-1",
          childThreadId: key,
          waveId,
          title: key,
          phase: "completed",
          completedAtMs: startedAtMs + 5_000,
        },
        startedAtMs,
      );
    useCockpitStore.setState({
      subagentTelemetryByKey: {
        "old-a": seat("old-a", "run-1:wave-0", 1_700_000_000_000),
        "old-b": seat("old-b", "run-1:wave-0", 1_700_000_001_000),
        "new-a": seat("new-a", "run-2:wave-0", 1_700_000_050_000),
        "new-b": seat("new-b", "run-2:wave-0", 1_700_000_051_000),
      },
      pinnedCompareKeysByThreadId: { "thread-1": ["new-a", "new-b"] },
      selectedWaveIdByThreadId: { "thread-1": "run-1:wave-0" },
    });
    await renderApp();

    const councilSeats = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-observatory-seat-chip]")).map(
        (node) => node.getAttribute("data-observatory-seat-chip"),
      );
    const altC = () => settle(() => pressKey({ code: "KeyC", key: "c", altKey: true }));

    await altC();
    expect(useCockpitStore.getState().activeLens).toBe("council");
    expect(councilSeats()).toEqual(["old-a", "old-b"]);

    await settle(() =>
      container.querySelector<HTMLButtonElement>('[data-report-seat="old-b"]')!.click(),
    );
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("old-b");

    await altC();
    expect(useCockpitStore.getState().activeLens).toBe("council");
    expect(councilSeats()).toEqual(["old-a", "old-b"]);

    await settle(() => pressKey({ code: "Digit2", key: "@", altKey: true, shiftKey: true }));
    await settle(() => pressKey({ code: "Digit3", key: "#", altKey: true, shiftKey: true }));
    expect(useCockpitStore.getState().activeLens).toBe("council");
    expect(councilSeats()).toEqual(["old-a", "old-b"]);
  });

  it("shows the Council picker with completed multi-seat waves and opens a clean matrix topbar", async () => {
    await preloadLenses();
    seedWorkspace();
    const { shell } = useCockpitStore.getState();
    useCockpitStore.setState({
      activeThreadId: null,
      activeThread: createInitialActiveThreadState(),
      shell: {
        ...shell,
        threadsById: {
          "thread-1": { ...shell.threadsById["thread-1"]!, activeSubagentCount: 0 },
          "thread-2": makeThreadShell("thread-2", { title: "Docs pass", activeSubagentCount: 1 }),
          "child-9": makeThreadShell("child-9", {
            title: "Nested seat",
            activeSubagentCount: 3,
            lineage: {
              parentThreadId: "thread-1",
              relationshipToParent: "subagent",
              rootThreadId: "thread-1",
            },
          }),
        },
      },
    });
    await renderApp();

    await settle(() => useCockpitStore.getState().setActiveLens("council"));
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    await settle(() => useCockpitStore.getState().setCompareOpen(true));
    expect(useCockpitStore.getState().compareOpen).toBe(false);
    expect(useCockpitStore.getState().activeLens).toBe("council");

    const candidates = Array.from(container.querySelectorAll("[data-council-candidate]")).map(
      (node) => node.getAttribute("data-council-candidate"),
    );
    expect(candidates).toEqual(["thread-1"]);

    await settle(() =>
      container.querySelector<HTMLButtonElement>('[data-council-candidate="thread-1"]')?.click(),
    );
    const state = useCockpitStore.getState();
    expect(state.activeThreadId).toBe("thread-1");
    expect(state.activeLens).toBe("council");
    expect(state.compareOpen).toBe(true);

    const compare = container.querySelector('[aria-label="Council Compare"]');
    expect(compare).not.toBeNull();
    expect(compare?.querySelector('[aria-label="Verdict strip"]')).toBeNull();
    expect(compare?.textContent).not.toContain("Showing");
    expect(compare?.textContent).not.toContain("Insert Digest");
    const rawToggles = Array.from(compare?.querySelectorAll("button") ?? []).filter(
      (button) => button.textContent?.trim() === "Raw Columns",
    );
    expect(rawToggles).toHaveLength(1);
  });

  it("returns Escape to Constellation without a thread and to Synapse with one", async () => {
    await preloadLenses();
    seedWorkspace();
    useCockpitStore.setState({
      activeThreadId: null,
      activeThread: createInitialActiveThreadState(),
      activeLens: "grid",
    });
    await renderApp();

    await settle(() => pressKey({ key: "Escape" }));
    expect(useCockpitStore.getState().activeLens).toBe("constellation");
    await settle(() => pressKey({ key: "Escape" }));
    expect(useCockpitStore.getState().activeLens).toBe("constellation");

    await settle(() => pressKey({ code: "Digit2", key: "2", altKey: true }));
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });

  it("captures a return point when browsing threads from Triage", () => {
    seedWorkspace();
    const { shell } = useCockpitStore.getState();
    useCockpitStore.setState({
      shell: {
        ...shell,
        threadsById: {
          ...shell.threadsById,
          "thread-2": makeThreadShell("thread-2", { title: "Docs pass" }),
        },
      },
    });
    useCockpitStore.getState().setActiveLens("triage");
    useCockpitStore.getState().selectThread("thread-2", { keepLens: true });

    const state = useCockpitStore.getState();
    expect(state.activeLens).toBe("triage");
    expect(state.activeThreadId).toBe("thread-2");
    expect(state.attentionReturnPoint?.threadId).toBe("thread-1");
  });

  it("counts active seats once, skips archived repos, and omits search and quota displays from the topbar", async () => {
    await preloadLenses();
    seedWorkspace();
    const { shell } = useCockpitStore.getState();
    useCockpitStore.setState({
      activeLens: "constellation",
      providers: [
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [
              { kind: "session", id: "session", label: "5h", usedPercent: 22 },
              { kind: "weekly", id: "weekly", label: "7d", usedPercent: 64 },
            ],
          },
        }),
        makeClaudeProvider({
          instanceId: "claude-off",
          displayName: "Claude Off",
          enabled: false,
          usageLimits: {
            checkedAt: T0,
            windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 49 }],
          },
        }),
      ],
      shell: {
        ...shell,
        projectsById: {
          ...shell.projectsById,
          "proj-old": makeProject({ id: "proj-old", title: "Old", archivedAt: T0 }),
        },
        threadsById: {
          ...shell.threadsById,
          "child-1": makeThreadShell("child-1", {
            status: "running",
            activeSubagentCount: 1,
            lineage: {
              parentThreadId: "thread-1",
              relationshipToParent: "subagent",
              rootThreadId: "thread-1",
            },
          }),
          "thread-old": makeThreadShell("thread-old", {
            projectId: "proj-old",
            activeSubagentCount: 5,
          }),
        },
      },
    });
    await renderApp();

    const topbar = container.querySelector('[data-slot="synaptic-topbar"]');
    expect(topbar?.textContent).toContain("CONSTELLATION // ORCHESTRATORS 1 · ACTIVE AGENTS 2");
    expect(topbar?.querySelector('[data-slot="synaptic-quota-chips"]')).toBeNull();
    expect(topbar?.querySelector("[data-quota-chip]")).toBeNull();
    expect(topbar?.textContent).not.toContain("36%");
    expect(topbar?.textContent).not.toContain("78%");
    expect(topbar?.textContent).not.toContain("51%");
    expect(topbar?.textContent).not.toContain("Ctrl+E");
    expect(topbar?.querySelector('button[aria-label^="Search fleet"]')).toBeNull();
  });

  it("folds lone tool rows into a summary chip under narrative focus and the header chip shows all tools", async () => {
    const commandRow: WireOrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: "cmd-1",
      item: {
        id: "cmd-1",
        type: "command_execution",
        threadId: "thread-1",
        runId: "run-1",
        nodeId: "node-cmd-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "vp test run",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        input: "vp test run",
        exitCode: 0,
      },
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1", {
          turnItems: [commandRow.item],
          visibleTurnItems: [commandRow],
        }),
      },
    });

    await act(async () => {
      root.render(<Timeline threadId="thread-1" fleetVisible={true} onOpenImage={vi.fn()} />);
      await Promise.resolve();
    });
    // Routine tools fold by default under Tool grouping = "turns" (narrative focus on).
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(1);
    expect(container.textContent).toContain("Ran 1 command");

    act(() => useCockpitStore.getState().setSynapseNarrativeFocus(false));
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(0);

    act(() => useCockpitStore.getState().setSynapseNarrativeFocus(true));
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(1);
    expect(container.textContent).toContain("Ran 1 command");

    await act(async () => {
      root.render(<Timeline threadId="thread-1" fleetVisible={false} onOpenImage={vi.fn()} />);
      await Promise.resolve();
    });
    act(() => useCockpitStore.getState().setSynapseNarrativeFocus(true));
    // Narrative focus no longer depends on the fleet rail; only raw tool rows turn it off.
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(1);
    act(() => useCockpitStore.getState().setShowRawDelegationTools(true));
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(0);
  });

  it("returns from Triage return points to Synapse, clears compareOpen on same-thread select, dismisses 1050px overlays on Alt+2, and switches lens on Alt+4", async () => {
    seedWorkspace();
    const { shell } = useCockpitStore.getState();
    useCockpitStore.setState({
      shell: {
        ...shell,
        threadsById: {
          ...shell.threadsById,
          "thread-2": makeThreadShell("thread-2", { title: "Second mission" }),
        },
      },
      activeLens: "triage",
      activeThreadId: "thread-1",
    });

    act(() => {
      useCockpitStore.getState().selectThread("thread-2", { keepLens: true });
    });
    expect(useCockpitStore.getState().attentionReturnPoint?.threadId).toBe("thread-1");
    expect(useCockpitStore.getState().attentionReturnPoint?.activeLens).toBe("synapse");
    act(() => {
      useCockpitStore.getState().returnToInterruptedWork();
    });
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");
    expect(useCockpitStore.getState().activeLens).toBe("synapse");

    useCockpitStore.setState({ activeLens: "council", compareOpen: true });
    act(() => {
      useCockpitStore.getState().selectThread("thread-1");
    });
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().compareOpen).toBe(false);

    setWindowWidth(1050);
    useCockpitStore.setState({
      activeLens: "constellation",
      fleetOpenByThreadId: { "thread-1": true },
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
      },
    });
    await renderApp();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "2", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();

    setWindowWidth(1440);
    useCockpitStore.setState({
      activeLens: "grid",
      inspectedChild: {
        ...useCockpitStore.getState().inspectedChild,
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
      },
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit4", key: "4", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });
});

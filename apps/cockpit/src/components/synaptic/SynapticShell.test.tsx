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
      import("../StreamColumn.tsx"),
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
      import("../StreamColumn.tsx"),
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

    // Topbar shows brand wordmark, provider quota chip, and live Needs You pill.
    const topbar = container.querySelector('[data-slot="synaptic-topbar"]');
    expect(topbar?.textContent).toContain("Хоботница");
    expect(topbar?.textContent).toContain("78%");
    expect(topbar?.textContent).toContain("1 NEEDS YOU");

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

    // Alt+Shift+3 opens Council Arena defaulting to Council Verdict Matrix.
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
    const matrixToggle = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Matrix",
    );
    expect(matrixToggle?.getAttribute("aria-pressed")).toBe("true");

    // Clicking the Triage dock button switches to Attention Triage lens.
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

  it("falls back to the drawer instead of clipping the inline Stage below 1200px with inline nav", async () => {
    await preloadLenses();
    setWindowWidth(1100);
    seedWorkspace();
    await renderApp();

    const grid = () => container.querySelector<HTMLElement>("[data-spatial-preset]");
    expect(container.querySelector("[data-synapse-execution-stage]")).toBeNull();
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();
    expect(grid()?.style.gridTemplateColumns).toBe("minmax(224px, 252px) minmax(0, 1fr)");

    await settle(() => pressKey({ key: "Escape" }));
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(false);

    await settle(() => {
      useCockpitStore.getState().setFleetRailOpen("thread-1", true);
      setWindowWidth(1440);
    });
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    expect(container.querySelector("[data-right-panel-overlay]")).toBeNull();
    expect(grid()?.style.gridTemplateColumns).toBe(
      "minmax(224px, 252px) minmax(440px, 1.15fr) minmax(380px, 0.95fr)",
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
      'button[aria-label="Toggle Fleet Rail (Alt+3)"]',
    );
    await settle(() => fleetToggle?.click());
    expect(useCockpitStore.getState().fleetOpenByThreadId["thread-1"]).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    expect(container.querySelector("[data-synapse-execution-stage]")).toBeNull();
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

  it("counts active seats once, skips archived repos and disabled providers, and shows the tightest quota", async () => {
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
    expect(topbar?.textContent).toContain("CONSTELLATION // 1 REPOS · 2 ACTIVE SEATS");
    expect(topbar?.textContent).toContain("36%");
    expect(topbar?.textContent).not.toContain("78%");
    expect(topbar?.textContent).not.toContain("51%");
    expect(topbar?.textContent).toContain("Ctrl+K");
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
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(1);
    expect(container.textContent).toContain("Ran 1 command");

    act(() => useCockpitStore.getState().setSynapseNarrativeFocus(false));
    expect(container.querySelectorAll("[data-work-log-group]")).toHaveLength(0);

    await act(async () => {
      root.render(<Timeline threadId="thread-1" fleetVisible={false} onOpenImage={vi.fn()} />);
      await Promise.resolve();
    });
    act(() => useCockpitStore.getState().setSynapseNarrativeFocus(true));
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

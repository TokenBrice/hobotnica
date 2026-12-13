import type {
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import type { Root } from "react-dom/client";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { App } from "../../App.tsx";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  T0,
  makeClaudeProvider,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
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
});

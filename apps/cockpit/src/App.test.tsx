import type {
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, lazy, Suspense } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { PanelErrorBoundary } from "./components/PanelErrorBoundary.tsx";
import { useCockpitStore } from "./state/cockpitStore.ts";
import { readPersistedSplitRatios } from "./state/workspaceLayout.ts";
import { soloWorkspace } from "./state/chatWorkspace.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  T0,
  T1,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  setNativeValue,
  setWindowWidth,
  useCockpitTestRoot,
  T0_MS,
  makeAutoProjection,
  makeAutoShell,
} from "./testUtils/cockpitFixtures.ts";
import type { Root } from "react-dom/client";

describe("App spatial presets and keyboard shortcuts", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("App resolves spatial grid presets and handles AZERTY event.code shortcuts across desktop and 1250px half-tile", async () => {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Orchestrator Main",
          activeSubagentCount: 2,
        }),
        "thread-2": makeThreadShell("thread-2", {
          title: "Blocked Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-2", kind: "command", createdAt: T0 },
        }),
      },
    };
    const projection = makeProjection("thread-1");
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry(
        {
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
          title: "Codex Reviewer",
          providerDriver: "codex",
        },
        1_700_000_000_000,
      ),
      "child-2": makeTelemetryEntry(
        {
          key: "child-2",
          subagentId: "sub-2",
          owningThreadId: "thread-1",
          childThreadId: "child-2",
          title: "Claude Reviewer",
          providerDriver: "claudeAgent",
          startedAtMs: 1_700_000_005_000,
        },
        1_700_000_000_000,
      ),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      workspace: soloWorkspace("thread-1"),
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      subagentTelemetryByKey,
      fleetOpenByThreadId: { "thread-1": false },
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const getWorkspaceRoot = () => container.querySelector<HTMLDivElement>("[data-spatial-preset]");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("solo");

    // Alt+Digit3 toggles Fleet Rail open -> "fleet" preset.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit3", key: '"', altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+KeyC toggles Council Compare takeover -> "compare" preset.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyC", key: "c", altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("compare");

    // Escape closes Compare back to "fleet".
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+Digit4 inspects first active agent -> "inspect" preset, then Alt+KeyP pins it for compare.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit4", key: "'", altKey: true, cancelable: true }),
      );
    });
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("inspect");
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");

    act(() => useCockpitStore.getState().toggleFocus());
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("solo");
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit4", key: "4", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().workspace.focus).toBe(true);
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("inspect");
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyP", key: "p", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().pinnedCompareKeysByThreadId["thread-1"]).toContain("child-1");

    // Ctrl+KeyK toggles Command Palette; the palette chunk loads before the first open settles.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      await import("./components/CommandPalette.tsx");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Command palette"]')).not.toBeNull();

    // Escape closes Command Palette without closing Inspector underneath.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");

    act(() => useCockpitStore.getState().toggleFocus());
    // At 1250px (desktop inline > 980px), Ctrl+B collapses & expands the inline sidebar cleanly.
    act(() => {
      setWindowWidth(1250);
    });
    expect(getWorkspaceRoot()?.getAttribute("data-half-tile")).toBe("false");
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "b", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(true);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "b", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().uiPrefs.sidebarCollapsed).toBe(false);

    // Resize to 900px (right-panel overlay <= 980px).
    act(() => {
      setWindowWidth(900);
    });
    expect(getWorkspaceRoot()?.getAttribute("data-half-tile")).toBe("true");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("fleet");

    // Alt+BracketRight switches narrow-tile Orchestrate -> Inspect overlay.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "BracketRight",
          key: "$",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(getWorkspaceRoot()?.getAttribute("data-spatial-preset")).toBe("inspect");

    // Resize to 720px (< 768px): Alt+Digit1 toggles Nav overlay sheet.
    act(() => {
      setWindowWidth(720);
    });
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit1", key: "&", altKey: true, cancelable: true }),
      );
      await import("./components/NavRail.tsx");
    });
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
    expect(container.querySelector('[data-nav-overlay="true"]')).not.toBeNull();

    // Alt+KeyU jumps to the oldest pending action and bumps focusNeedsYouNonce.
    const prevNonce = useCockpitStore.getState().focusNeedsYouNonce;
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-2");
    expect(useCockpitStore.getState().focusNeedsYouNonce).toBe(prevNonce + 1);
  });

  it("App ignores keydown event.repeat, switches half-tile inspect back to orchestrate on Alt+Digit2, and PanelErrorBoundary isolates panel failures", async () => {
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      commandPaletteOpen: false,
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    setWindowWidth(900);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // event.repeat: true on Ctrl+KeyK is ignored.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyK",
          key: "k",
          ctrlKey: true,
          repeat: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // In overlay inspect mode (<= 980px), Alt+Digit2 dismisses the Inspector overlay and focuses the main composer.
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).not.toBeNull();
    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Digit2",
          key: "é",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    act(() => {
      vi.runAllTimers();
    });
    vi.useRealTimers();
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).toBeNull();
    const composerTextarea = container.querySelector("main textarea");
    expect(composerTextarea).not.toBeNull();
    expect(document.activeElement).toBe(composerTextarea);

    // PanelErrorBoundary catches a rejecting React.lazy panel while preserving the main workspace and supports Retry.
    const RejectingLazyPanel = lazy(() => Promise.reject(new Error("Chunk download failed")));
    let shouldFail = true;
    function RecoverablePanel() {
      if (shouldFail) {
        return <RejectingLazyPanel />;
      }
      return <div>Recovered panel body</div>;
    }

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await act(async () => {
        root.render(
          <div>
            <main>Main conversation stays mounted</main>
            <PanelErrorBoundary panelName="Fleet Rail">
              <Suspense fallback={null}>
                <RecoverablePanel />
              </Suspense>
            </PanelErrorBoundary>
          </div>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Main conversation stays mounted");
      expect(container.textContent).toContain("Panel failed to load");
      expect(container.textContent).toContain("Chunk download failed");
      expect(container.textContent).toContain("Reload app");

      shouldFail = false;
      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      )!;
      act(() => {
        retryBtn.click();
      });
      expect(container.textContent).toContain("Recovered panel body");
      expect(container.textContent).toContain("Main conversation stays mounted");
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("App handles Ctrl+, SettingsModal toggle, Alt+] without half-tile double-toggle, Alt+C candidate gating, Alt+M, and lazy AddProjectModal creation", async () => {
    await Promise.all([
      import("./components/SettingsModal.tsx"),
      import("./components/AddProjectModal.tsx"),
    ]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const createNewProject = vi.fn().mockResolvedValue({
      projectId: "proj-fresh",
      workspaceRoot: "/workspace/fresh",
      commitError: null,
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-only": makeTelemetryEntry(
        {
          key: "child-only",
          subagentId: "sub-only",
          owningThreadId: "thread-1",
          childThreadId: "child-only",
        },
        1_700_000_000_000,
      ),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      createNewProject,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      subagentTelemetryByKey,
      halfTileMode: "orchestrate",
    });

    setWindowWidth(900);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // Alt+C opens the Council picker when fewer than two candidates exist.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyC", key: "c", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().activeLens).toBe("council");
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyC", key: "c", altKey: true, cancelable: true }),
      ),
    );
    expect(useCockpitStore.getState().activeLens).toBe("synapse");

    // Wave 2C regression: Alt+] at 1250px with inspectedChild.target === null enters inspect without double-toggling back.
    expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "BracketRight",
          key: "$",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-only");
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

    // Alt+M (AZERTY event.key === "m", physical Semicolon) switches half-tile inspect back to orchestrate so docked Model Picker can open.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");

    // Ctrl+, (AZERTY-safe event.key === ",") toggles SettingsModal open and closed.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Comma",
          key: ",",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>("#settings-tab-general")!.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-controls="settings-section-projects"]')!
        .click(),
    );
    const directory = container.querySelector<HTMLInputElement>("#settings-project-base-dir")!;
    const originalDirectory = directory.value;
    act(() => setNativeValue(directory, "/pending"));
    const save = new KeyboardEvent("keydown", {
      code: "KeyS",
      key: "s",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      directory.dispatchEvent(save);
    });
    expect(save.defaultPrevented).toBe(true);
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsDiscardPrompt).toBeNull();
    expect(directory.value).toBe("/pending");
    act(() => setNativeValue(directory, originalDirectory));

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Comma",
          key: ",",
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).toBeNull();

    // Opening AddProjectModal lazily mounts it and creating a project selects it as active scope.
    await act(async () => {
      useCockpitStore.getState().openAddProjectModal();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Add project"]')).not.toBeNull();

    const newProjectOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("New project"),
    ) as HTMLButtonElement | undefined;
    expect(newProjectOption).toBeDefined();
    act(() => {
      newProjectOption!.click();
    });
    const nameInput = container.querySelector<HTMLInputElement>("input#add-project-new-name");
    expect(nameInput).not.toBeNull();
    act(() => {
      setNativeValue(nameInput!, "Fresh App");
    });
    const createBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Create project",
    ) as HTMLButtonElement | undefined;
    expect(createBtn).toBeDefined();
    await act(async () => {
      createBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createNewProject).toHaveBeenCalledWith({ name: "Fresh App" });
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-fresh");
    expect(useCockpitStore.getState().addProjectModalOpen).toBe(false);
  });

  it("App blocks workspace shortcuts and marks background workspace inert while SettingsModal or AddProjectModal is open", async () => {
    await Promise.all([
      import("./components/SettingsModal.tsx"),
      import("./components/AddProjectModal.tsx"),
      import("./components/ModelPickerPopover.tsx"),
    ]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Main Orchestrator" }),
      },
    };
    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      providers: [readyProvider],
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const getWorkspaceRoot = () => container.querySelector<HTMLDivElement>("[data-spatial-preset]");
    const composerTextarea = container.querySelector<HTMLTextAreaElement>("main textarea")!;
    const modelPickerTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider and model"]',
    )!;
    expect(composerTextarea).not.toBeNull();
    expect(modelPickerTrigger).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(false);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBeNull();

    // Open SettingsModal -> workspace is inert & aria-hidden, dialog stays outside inert root, Alt+2 / Alt+M / Ctrl+K blocked.
    await act(async () => {
      useCockpitStore.getState().openSettingsModal("general");
      await Promise.resolve();
      await Promise.resolve();
    });
    const settingsDialog = container.querySelector('[role="dialog"][aria-label="Settings"]');
    expect(settingsDialog).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(true);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBe("true");
    expect(getWorkspaceRoot()?.contains(settingsDialog)).toBe(false);

    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "é", altKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      vi.runAllTimers();
    });
    vi.useRealTimers();

    expect(document.activeElement).not.toBe(composerTextarea);
    expect(modelPickerTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // Ctrl+, (AZERTY event.key === ",") still closes SettingsModal and clears inert.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(false);

    // Open AddProjectModal -> workspace is inert, Alt+2 / Alt+M / Ctrl+, / Ctrl+K all blocked.
    await act(async () => {
      useCockpitStore.getState().openAddProjectModal();
      await Promise.resolve();
      await Promise.resolve();
    });
    const addProjectDialog = container.querySelector('[role="dialog"][aria-label="Add project"]');
    expect(addProjectDialog).not.toBeNull();
    expect(getWorkspaceRoot()?.hasAttribute("inert")).toBe(true);
    expect(getWorkspaceRoot()?.getAttribute("aria-hidden")).toBe("true");
    expect(getWorkspaceRoot()?.contains(addProjectDialog)).toBe(false);

    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Digit2", key: "é", altKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, cancelable: true }),
      );
      vi.runAllTimers();
    });
    vi.useRealTimers();

    expect(document.activeElement).not.toBe(composerTextarea);
    expect(modelPickerTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);
  });

  it("App handles AZERTY event.key for Alt+M (opening ModelPicker on first press from quarter-tile Inspector) and Ctrl+,", async () => {
    await Promise.all([
      import("./components/SettingsModal.tsx"),
      import("./components/ModelPickerPopover.tsx"),
    ]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Quarter-tile Thread" }),
      },
    };
    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      providers: [readyProvider],
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    setWindowWidth(750);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");
    expect(container.querySelector('[data-right-panel-overlay="inspector"]')).not.toBeNull();

    // AZERTY comma key on physical KeyM must NOT trigger Alt+M.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

    // jsdom emits a window blur when the removed Inspector focus is followed by the popover input.
    act(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });

    // AZERTY M key on physical Semicolon opens ModelPicker on the VERY FIRST press from quarter-tile Inspector!
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "Semicolon",
          key: "m",
          altKey: true,
          cancelable: true,
        }),
      );
      await vi.dynamicImportSettled();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    const modelPickerTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider and model"]',
    );
    expect(modelPickerTrigger).not.toBeNull();
    expect(modelPickerTrigger?.getAttribute("aria-expanded")).toBe("true");

    // Close ModelPicker before testing Ctrl+,.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(modelPickerTrigger?.getAttribute("aria-expanded")).toBe("false");

    // AZERTY semicolon key on physical Comma must NOT open Settings.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Comma", key: ";", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);

    // AZERTY comma key on physical KeyM opens Settings.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyM", key: ",", ctrlKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(container.querySelector('[role="dialog"][aria-label="Settings"]')).not.toBeNull();
  });

  it("Alt+U while Compare is open on the current thread closes Compare and focuses NeedsYouTray", async () => {
    await Promise.all([
      import("./components/NeedsYouTray.tsx"),
      import("./components/CouncilCompare.tsx"),
    ]);

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const pendingProjection = makeProjection("thread-1", {
      runtimeRequests: [
        {
          id: "req-compare-1",
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-compare-1",
          type: "approval_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Approve migration",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-compare-1",
          requestKind: "command",
          prompt: "vp run migrate",
        },
      ],
    });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Compare Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-compare-1", kind: "command", createdAt: T0 },
        }),
      },
    };
    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-1": makeTelemetryEntry(
        {
          key: "child-1",
          subagentId: "sub-1",
          owningThreadId: "thread-1",
          childThreadId: "child-1",
        },
        1_700_000_000_000,
      ),
      "child-2": makeTelemetryEntry(
        {
          key: "child-2",
          subagentId: "sub-2",
          owningThreadId: "thread-1",
          childThreadId: "child-2",
          startedAtMs: 1_700_000_005_000,
        },
        1_700_000_000_000,
      ),
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: pendingProjection,
      },
      subagentTelemetryByKey,
      compareOpen: true,
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(
      container.querySelector("[data-spatial-preset]")?.getAttribute("data-spatial-preset"),
    ).toBe("compare");
    expect(container.querySelector('[aria-label="Needs You action tray"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
      await vi.dynamicImportSettled();
    });

    expect(useCockpitStore.getState().compareOpen).toBe(false);
    const tray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(tray).not.toBeNull();
    expect(tray?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.hasAttribute("data-needs-you-card")).toBe(true);
    expect(useCockpitStore.getState().attentionReturnPoint?.compare).toEqual({
      kind: "fleet",
      seatKeys: ["child-1", "child-2"],
    });

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyR", key: "r", altKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();
    expect(useCockpitStore.getState().compareOpen).toBe(true);
  });

  it("does not replay an old focusNeedsYou request onto a later-arriving approval after NeedsYouTray unmounts and Composer has focus", async () => {
    await import("./components/NeedsYouTray.tsx");

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const makeApprovalProjection = (requestId: string, title: string) =>
      makeProjection("thread-1", {
        runtimeRequests: [
          {
            id: requestId,
            nodeId: "node-1",
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: "sess-1" },
            createdAt: T0,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            id: `item-${requestId}`,
            type: "approval_request",
            threadId: "thread-1",
            runId: "run-1",
            nodeId: "node-1",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title,
            startedAt: T0,
            completedAt: null,
            updatedAt: T0,
            requestId,
            requestKind: "command",
            prompt: "vp test",
          },
        ],
      });

    const baseShell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", {
          title: "Approval Focus Thread",
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-first", kind: "command", createdAt: T0 },
        }),
      },
    };

    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell: baseShell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeApprovalProjection("req-first", "Approve first step"),
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // 1. Focus first approval via requestFocusNeedsYou.
    await act(async () => {
      useCockpitStore.getState().requestFocusNeedsYou();
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstTray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(firstTray).not.toBeNull();
    expect(firstTray?.contains(document.activeElement)).toBe(true);

    // 2. Resolve approval -> lazy NeedsYouTray unmounts.
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 0,
              pendingRuntimeRequest: null,
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeProjection("thread-1"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="Needs You action tray"]')).toBeNull();

    // 3. Focus Composer textarea.
    const composerTextarea = container.querySelector<HTMLTextAreaElement>("main textarea")!;
    expect(composerTextarea).not.toBeNull();
    act(() => {
      composerTextarea.focus();
    });
    expect(document.activeElement).toBe(composerTextarea);

    // 4. Deliver brand new approval -> NeedsYouTray remounts, focus MUST stay on Composer textarea!
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 1,
              pendingRuntimeRequest: { id: "req-second", kind: "command", createdAt: T1 },
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeApprovalProjection("req-second", "Approve second step"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const remountedTray = container.querySelector('[aria-label="Needs You action tray"]');
    expect(remountedTray).not.toBeNull();
    expect(remountedTray?.textContent).toContain("Approve second step");
    expect(document.activeElement).toBe(composerTextarea);

    // 5. An unconsumed requestFocusNeedsYou fired while nothing is pending expires cleanly via clearFocusNeedsYou().
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 0,
              pendingRuntimeRequest: null,
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeProjection("thread-1"),
        },
      });
      useCockpitStore.getState().requestFocusNeedsYou();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().consumedFocusNeedsYouNonce).toBe(
      useCockpitStore.getState().focusNeedsYouNonce,
    );

    act(() => {
      composerTextarea.focus();
    });
    await act(async () => {
      useCockpitStore.setState({
        shell: {
          ...baseShell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              title: "Approval Focus Thread",
              pendingOperatorActionCount: 1,
              pendingRuntimeRequest: { id: "req-third", kind: "command", createdAt: T1 },
            }),
          },
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-1",
          projection: makeApprovalProjection("req-third", "Approve third step"),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="Needs You action tray"]')?.textContent).toContain(
      "Approve third step",
    );
    expect(document.activeElement).toBe(composerTextarea);
  });

  it("handles macOS Option+M (µ / KeyM) from quarter-tile Inspector and forwards Alt+M from HtmlRenderFrame shortcuts", async () => {
    await import("./components/ModelPickerPopover.tsx");
    const { matchesLetterShortcut } = await import("./state/cockpitHelpers.ts");
    const { buildCockpitHtmlRenderShortcutsMessage, isForwardedCockpitShortcut } =
      await import("./state/htmlRenderBridge.ts");

    // Full printable ASCII range (including space, '{', '}') must match strictly by logical key, never physical code.
    for (const asciiKey of [" ", "{", "}", ",", ";"]) {
      expect(
        matchesLetterShortcut(
          {
            key: asciiKey,
            code: "KeyM",
            altKey: true,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
          },
          "m",
          "KeyM",
        ),
      ).toBe(false);
    }
    expect(
      matchesLetterShortcut(
        {
          key: "ь",
          code: "KeyM",
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        },
        "m",
        "KeyM",
      ),
    ).toBe(true);

    expect(
      isForwardedCockpitShortcut({
        key: "m",
        code: "Semicolon",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isForwardedCockpitShortcut({
        key: "µ",
        code: "KeyM",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      buildCockpitHtmlRenderShortcutsMessage().params.shortcuts.some(
        (s) => s.key === "m" && s.altKey,
      ),
    ).toBe(true);

    const readyProvider: WireProviderStatus = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      installed: true,
      version: "1.0.0",
      checkedAt: T0,
      auth: { status: "authenticated" },
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          shortName: "Opus 4.6",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: { "thread-1": makeThreadShell("thread-1", { title: "Mac Option+M Thread" }) },
    };
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      providers: [readyProvider],
      activeThreadId: "thread-1",
      halfTileMode: "inspect",
      inspectedChild: {
        target: {
          key: "child-1",
          owningThreadId: "thread-1",
          subagentId: "sub-1",
          childThreadId: "child-1",
          origin: "app_owned",
        },
        activeThread: createInitialActiveThreadState(),
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
    });

    setWindowWidth(750);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // jsdom emits a window blur when the removed Inspector focus is followed by the popover input.
    act(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "µ",
          code: "KeyM",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().halfTileMode).toBe("orchestrate");
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select provider and model"]',
    );
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector('[role="dialog"][aria-label="Model and execution settings"]'),
    ).not.toBeNull();
  });

  it("resets ImageLightbox for a replacement gallery and blocks Ctrl+, and Ctrl+K while open", async () => {
    await import("./components/ImageLightbox.tsx");
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: { "thread-1": makeThreadShell("thread-1", { title: "Lightbox Thread" }) },
    };
    const imageTurnItem = {
      id: "item-img-1",
      type: "user_message" as const,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: T0,
      completedAt: T0,
      updatedAt: T0,
      createdBy: "user" as const,
      creationSource: "web" as const,
      messageId: "msg-img-1",
      inputIntent: "turn_start" as const,
      text: "Inspect screenshot",
      attachments: [
        {
          type: "image" as const,
          id: "att-img-1",
          name: "preview.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
    };
    const galleryItem = {
      ...imageTurnItem,
      id: "gallery",
      messageId: "gallery-message",
      ordinal: 0,
      attachments: ["first.png", "second.png"].map((name) => ({
        ...imageTurnItem.attachments[0]!,
        id: name,
        name,
      })),
    };
    const projectionWithImage = makeProjection("thread-1", {
      turnItems: [galleryItem, imageTurnItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: "thread-1",
          sourceItemId: galleryItem.id,
          item: galleryItem,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: "thread-1",
          sourceItemId: "item-img-1",
          item: imageTurnItem,
        },
      ],
    });
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/preview.png",
      expiresAt: T1,
    });
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      mintAssetUrl,
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: projectionWithImage,
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const imgBtn = container
      .querySelector<HTMLImageElement>('img[alt="preview.png"]')
      ?.closest("button");
    expect(imgBtn).not.toBeNull();
    const removeListener = vi.spyOn(window, "removeEventListener");
    const removedVoiceListeners = () =>
      removeListener.mock.calls.map(([type]) => type).filter((type) => type === "keyup");
    await act(async () =>
      container
        .querySelector<HTMLImageElement>('img[alt="second.png"]')!
        .closest("button")!
        .click(),
    );
    expect(removedVoiceListeners()).toEqual([]);
    const gallery = container.querySelector('[role="dialog"][aria-label="second.png"]')!;
    expect(gallery.textContent).toContain("2 / 2");
    act(() =>
      gallery.querySelector<HTMLButtonElement>('[aria-label="Show image at full size"]')!.click(),
    );
    expect(gallery.querySelector('[aria-label="Fit image to screen"]')).not.toBeNull();
    await act(async () => {
      imgBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="dialog"][aria-label="preview.png"]')).not.toBeNull();

    expect(
      container.querySelector(
        '[role="dialog"][aria-label="preview.png"] [aria-label="Show image at full size"]',
      ),
    ).not.toBeNull();
    // Global shortcuts must be blocked while the lightbox is open.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: ",", code: "Comma", ctrlKey: true, cancelable: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, cancelable: true }),
      );
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
    expect(useCockpitStore.getState().commandPaletteOpen).toBe(false);

    // Escape closes the lightbox cleanly.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(container.querySelector('[role="dialog"][aria-label="preview.png"]')).toBeNull();
  });
});

describe("App overlays, composer focus, and lazy panel errors", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("at 900px with Fleet overlay open and pending approvals, Alt+U and Fleet Review both close Fleet overlay and focus the visible Approve button", async () => {
    await Promise.all([
      import("./components/FleetRail.tsx"),
      import("./components/NeedsYouTray.tsx"),
      import("./components/ChatPane.tsx"),
    ]);

    const threadId = "thread-overlay-needs-you";
    const childThreadId = "child-approval-1";
    const childRequestId = "req-child-approve-1";
    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const getTurnItem = vi.fn().mockResolvedValue({
      item: {
        id: `turn-item:runtime-request:${childRequestId}`,
        type: "approval_request" as const,
        threadId: childThreadId,
        runId: "run-child-1",
        nodeId: "node-child-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: "Approve child shell step",
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        requestId: childRequestId,
        requestKind: "command" as const,
        prompt: "vp test",
      },
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        [threadId]: makeAutoShell(threadId, {
          title: "Overlay Approval Thread",
          pendingOperatorActionCount: 1,
          activeSubagentCount: 1,
        }),
        [childThreadId]: makeAutoShell(childThreadId, {
          createdBy: "agent",
          creationSource: "provider",
          title: "Codex Worker",
          status: "waiting",
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
          pendingRuntimeRequest: {
            id: childRequestId,
            kind: "command",
            createdAt: T0,
          },
        }),
      },
    };

    const projection = makeAutoProjection(threadId, {
      runtimeRequests: [
        {
          id: "req-root-approve-1",
          nodeId: "node-root-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-root-approve-1",
          type: "approval_request",
          threadId,
          runId: "run-1",
          nodeId: "node-root-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Approve root command",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-root-approve-1",
          requestKind: "command",
          prompt: "git status",
        },
      ],
    });

    const subagentTelemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      [childThreadId]: makeTelemetryEntry({
        key: childThreadId,
        subagentId: "sub-worker-1",
        owningThreadId: threadId,
        childThreadId,
        title: "Codex Worker",
        phase: "awaiting_approval",
        pendingActions: [
          {
            kind: "approval",
            targetThreadId: childThreadId,
            requestId: childRequestId,
            audience: "operator",
            summary: "Approve child shell step",
            awaitingSinceMs: T0_MS,
          },
        ],
      }),
    };

    setWindowWidth(900);
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      getTurnItem,
      shell,
      activeThreadId: threadId,
      fleetOpenByThreadId: { [threadId]: true },
      subagentTelemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection,
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // Fleet renders as a covering overlay at 900px.
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();

    // 1. Alt+U dismisses the covering Fleet overlay AND focuses the visible Approve button.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyU", key: "u", altKey: true, cancelable: true }),
      );
      await vi.dynamicImportSettled();
    });

    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).toBeNull();
    const trayAfterAltU = container.querySelector('[aria-label="Needs You action tray"]');
    expect(trayAfterAltU).not.toBeNull();
    expect(trayAfterAltU?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toContain("Approve");

    // 2. Re-open Fleet overlay and click Fleet's amber Review button -> closes overlay AND focuses Approve.
    await act(async () => {
      useCockpitStore.getState().setFleetRailOpen(threadId, true);
      await Promise.resolve();
      await Promise.resolve();
    });
    const fleetOverlay = container.querySelector('[data-right-panel-overlay="fleet"]');
    expect(fleetOverlay).not.toBeNull();

    const reviewBtn = Array.from(fleetOverlay!.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Review",
    );
    expect(reviewBtn).toBeDefined();

    await act(async () => {
      reviewBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useCockpitStore.getState().fleetOpenByThreadId[threadId]).toBe(false);
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).toBeNull();
    const childCard = container.querySelector(`[data-request-id="${childRequestId}"]`);
    expect(childCard).not.toBeNull();
    expect(childCard?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toContain("Approve");
  });

  it("opens pane-local Find on Ctrl+F, escalates to library search on second Ctrl+F, and cycles split panes with Ctrl+PageDown", async () => {
    await import("./components/TimelineFindBar.tsx");

    const initialize = vi.fn().mockResolvedValue({ authenticated: true });
    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject() },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { title: "Pane One" }),
        "thread-2": makeThreadShell("thread-2", { title: "Pane Two" }),
      },
    };
    const proj1 = makeProjection("thread-1");
    const proj2 = makeProjection("thread-2");

    setWindowWidth(1440);
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize,
      shell,
      activeThreadId: "thread-1",
      workspace: {
        order: ["thread-1", "thread-2"],
        recent: ["thread-1", "thread-2"],
        count: 2,
        focus: false,
        replacement: null,
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: proj1,
      },
      rootThreadsById: {
        "thread-2": {
          ...createInitialActiveThreadState(),
          threadId: "thread-2",
          projection: proj2,
        },
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
    });

    // First Ctrl+F opens pane-local Find inside the active pane.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const findBar = container.querySelector(
      '[data-chat-pane="thread-1"] [data-timeline-find-bar="true"]',
    );
    expect(findBar).not.toBeNull();

    // Second Ctrl+F while Find is already open escalates to All-Threads library search.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(
      useCockpitStore.getState().navOverlayOpen ||
        !useCockpitStore.getState().uiPrefs.sidebarCollapsed,
    ).toBe(true);

    // Ctrl+PageDown cycles active split pane to thread-2; Ctrl+PageUp cycles back to thread-1.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "PageDown",
          key: "PageDown",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-2");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "PageUp",
          key: "PageUp",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");
  });
});

describe("App pane splitter and scheduled focus", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  async function renderPanes(order = ["thread-1", "thread-2"]) {
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject() },
        threadsById: Object.fromEntries(order.map((id) => [id, makeThreadShell(id)])),
      },
      activeThreadId: "thread-1",
      workspace: { order, recent: order, count: 2, focus: false, replacement: null },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection("thread-1"),
      },
    });
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }

  const splitter = () => container.querySelector<HTMLElement>("[data-pane-splitter]")!;
  const firePointer = (type: string, pointerId: number, clientX: number, target?: EventTarget) =>
    act(() => {
      (target ?? window).dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId, clientX }),
      );
    });
  const columns = () =>
    container.querySelector<HTMLElement>("[data-thread-panes]")!.style.gridTemplateColumns;
  function countRatioWrites() {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    return () => setItem.mock.calls.filter(([key]) => key.includes("split")).length;
  }

  it("drags with one captured pointer and persists the ratios once on release", async () => {
    await renderPanes();
    const capture = vi.fn();
    splitter().setPointerCapture = capture;
    const writes = countRatioWrites();
    const before = columns();

    firePointer("pointerdown", 7, 700, splitter());
    expect(capture).toHaveBeenCalledWith(7);
    expect(splitter().dataset.dragging).toBe("true");
    firePointer("pointermove", 8, 200);
    expect(columns()).toBe(before);
    firePointer("pointermove", 7, 740);
    firePointer("pointermove", 7, 780);
    const dragged = columns();
    expect(dragged).not.toBe(before);
    expect(writes()).toBe(0);

    firePointer("pointerup", 8, 780);
    expect(splitter().dataset.dragging).toBe("true");
    firePointer("pointerup", 7, 780);
    expect(splitter().dataset.dragging).toBeUndefined();
    expect(writes()).toBe(1);
    expect(readPersistedSplitRatios()[2][0]).toBeGreaterThan(1);

    firePointer("pointermove", 7, 900);
    expect(columns()).toBe(dragged);

    act(() => {
      splitter().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(columns()).not.toBe(dragged);
    expect(writes()).toBe(2);
  });

  it.each(["blur", "lostpointercapture"])("ends a drag on %s", async (ending) => {
    await renderPanes();
    const writes = countRatioWrites();
    firePointer("pointerdown", 7, 700, splitter());
    firePointer("pointermove", 7, 740);
    const dragged = columns();
    if (ending === "blur") act(() => void window.dispatchEvent(new Event("blur")));
    else firePointer("lostpointercapture", 7, 740, splitter());
    expect(splitter().dataset.dragging).toBeUndefined();
    firePointer("pointermove", 7, 800);
    expect(columns()).toBe(dragged);
    expect(writes()).toBe(1);
  });

  it("releases the drag listeners when the workspace unmounts mid-drag", async () => {
    await renderPanes();
    const writes = countRatioWrites();
    firePointer("pointerdown", 7, 700, splitter());
    firePointer("pointermove", 7, 740);
    act(() => root.render(<div />));
    expect(writes()).toBe(1);
    const saved = readPersistedSplitRatios();
    firePointer("pointermove", 7, 900);
    firePointer("pointerup", 7, 900);
    expect(readPersistedSplitRatios()).toEqual(saved);
    expect(writes()).toBe(1);
  });

  function captureFrames() {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1_000;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
      nextFrame += 1;
      frames.set(nextFrame, callback);
      return nextFrame;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const runFrame = () =>
      act(() => {
        const due = [...frames.values()];
        frames.clear();
        for (const callback of due) callback(16);
      });
    return { frames, runFrame };
  }
  const pressAlt = (digit: 1 | 2) =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: `Digit${digit}`,
        key: `${digit}`,
        altKey: true,
        cancelable: true,
      }),
    );

  it("lets a newer composer request retire a panel focus still waiting for its rail", async () => {
    await import("./components/StreamColumn.tsx");
    await renderPanes(["thread-1"]);
    act(() => useCockpitStore.getState().setSidebarCollapsed(true));
    const { runFrame } = captureFrames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => {
      pressAlt(1);
      pressAlt(2);
    });
    act(() => vi.runOnlyPendingTimers());
    runFrame();
    const composer = container.querySelector("[data-composer-card] textarea");
    expect(composer).not.toBeNull();
    expect(container.querySelector('[aria-label="Workspace navigation"] input')).not.toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("cancels scheduled panel and composer focus when the workspace unmounts", async () => {
    await renderPanes(["thread-1"]);
    act(() => useCockpitStore.getState().setSidebarCollapsed(true));
    const { frames } = captureFrames();
    act(() => {
      pressAlt(1);
      expect(frames.size).toBeGreaterThan(0);
      root.render(<div />);
    });
    expect(frames.size).toBe(0);

    await renderPanes(["thread-1"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => {
      pressAlt(2);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      root.render(<div />);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

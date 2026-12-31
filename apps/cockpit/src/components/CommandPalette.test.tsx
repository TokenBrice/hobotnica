import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireServerSettings,
  WireSubagentTelemetryEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import { NEW_THREAD_DRAFT_KEY } from "../state/store/pendingLaunch.ts";
import {
  makeAutoProjection,
  makeAutoShell,
  makeProject,
  makeProject as fixtureMakeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  setNativeValue,
  setWindowWidth,
  T0 as FIXTURE_T0,
  T0_MS,
  T1,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function makeProjectionWithPlan(threadId: string): WireOrchestrationV2ThreadProjection {
  return makeProjection(threadId, {
    plans: [
      {
        id: "plan-1",
        threadId,
        runId: null,
        nodeId: "node-1",
        status: "active",
        kind: "todo_list",
        steps: [{ id: "s1", text: "Write tests", status: "pending" }],
      },
    ],
  });
}

function findOption(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) =>
    el.textContent?.includes(label),
  );
}

describe("CommandPalette thread actions and combobox semantics", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  function renderPalette(
    thread: WireOrchestrationV2ThreadShell | null,
    options: {
      readonly projection?: WireOrchestrationV2ThreadProjection;
    } = {},
  ) {
    const onOpenModelPicker = vi.fn();
    const mocks = {
      dispatchCommand: vi.fn().mockResolvedValue({ sequence: 1 }),
      openInEditor: vi.fn().mockResolvedValue(undefined),
      selectThread: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      toggleRunControlBar: vi.fn(),
    };
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject() },
        threadsById: thread ? { [thread.id]: thread } : {},
      },
      activeThreadId: thread?.id ?? null,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: thread?.id ?? null,
        projection: options.projection ?? null,
      },
      commandPaletteOpen: true,
      ...mocks,
    });
    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} onOpenModelPicker={onOpenModelPicker} />);
    });
    return { ...mocks, onOpenModelPicker };
  }

  it("offers Settle, Fork, Open in editor, and Switch model for an active thread via direct store calls", async () => {
    const mocks = renderPalette(makeThreadShell("thread-1"));

    const threadGroup = container.querySelector('[role="group"][aria-label="This Thread"]');
    expect(threadGroup?.textContent).toContain("Settle thread");
    expect(threadGroup?.textContent).not.toContain("Pin thread");
    expect(threadGroup?.textContent).toContain("Fork thread");
    expect(threadGroup?.textContent).toContain("Open in editor");
    expect(threadGroup?.textContent).toContain("Switch model");

    act(() => {
      findOption(container, "Settle thread")!.click();
    });
    expect(mocks.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "thread.settle", threadId: "thread-1" }),
    );

    await act(async () => {
      findOption(container, "Fork thread")!.click();
      await Promise.resolve();
    });
    const forkCommand = mocks.dispatchCommand.mock.lastCall?.[0] as {
      readonly type: string;
      readonly sourceThreadId: string;
      readonly targetThreadId: string;
    };
    expect(forkCommand).toMatchObject({ type: "thread.fork", sourceThreadId: "thread-1" });
    expect(mocks.selectThread).toHaveBeenCalledWith(forkCommand.targetThreadId);

    act(() => {
      findOption(container, "Open in editor")!.click();
    });
    expect(mocks.openInEditor).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/workspace/hobotnica" }),
    );

    act(() => {
      findOption(container, "Switch model")!.click();
    });
    expect(mocks.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    expect(mocks.onOpenModelPicker).toHaveBeenCalledTimes(1);
  });

  it("leaves a fork in Threads when the user moved off its source before it landed", async () => {
    const mocks = renderPalette(makeThreadShell("thread-1"));
    let landFork: (value: { sequence: number }) => void = () => undefined;
    mocks.dispatchCommand.mockReturnValueOnce(
      new Promise<{ sequence: number }>((resolve) => {
        landFork = resolve;
      }),
    );
    act(() => {
      findOption(container, "Fork thread")!.click();
    });
    act(() => {
      useCockpitStore.setState({ activeThreadId: "thread-2" });
    });
    await act(async () => {
      landFork({ sequence: 2 });
      await Promise.resolve();
    });
    expect(mocks.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "thread.fork", sourceThreadId: "thread-1" }),
    );
    expect(mocks.selectThread).not.toHaveBeenCalled();
  });

  it("gates and opens Council Compare with the shared resolver: selected wave over mismatched pins", () => {
    const seat = (key: string, waveId: string, owningThreadId = "thread-1") =>
      makeTelemetryEntry({ key, subagentId: key, owningThreadId, waveId });
    renderPalette(makeThreadShell("thread-1"));
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: { "w0-a": seat("w0-a", "run-1:wave-0") },
        pinnedCompareKeysByThreadId: { "thread-1": ["other-a", "w0-a"] },
      });
    });
    expect(findOption(container, "Toggle Council Compare")!.getAttribute("aria-disabled")).toBe(
      "true",
    );

    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          "w0-a": seat("w0-a", "run-1:wave-0"),
          "w0-b": seat("w0-b", "run-1:wave-0"),
          "w1-a": seat("w1-a", "run-1:wave-1"),
          "w1-b": seat("w1-b", "run-1:wave-1"),
          "other-a": seat("other-a", "run-9:wave-0", "thread-9"),
        },
        pinnedCompareKeysByThreadId: { "thread-1": ["other-a", "w1-a", "w1-b"] },
        selectedWaveIdByThreadId: { "thread-1": "run-1:wave-0" },
      });
    });
    const compare = findOption(container, "Toggle Council Compare")!;
    expect(compare.getAttribute("aria-disabled")).not.toBe("true");
    act(() => compare.click());
    const state = useCockpitStore.getState();
    expect(state.compareOpen).toBe(true);
    expect(state.compareSeatKeysByThreadId["thread-1"]).toEqual(["w0-a", "w0-b"]);
    expect(state.pinnedCompareKeysByThreadId["thread-1"]).toEqual(["other-a", "w1-a", "w1-b"]);
  });

  it("offers Switch model from a new-thread draft with no active thread", () => {
    const mocks = renderPalette(null);
    const draftGroup = container.querySelector('[role="group"][aria-label="Draft"]');
    expect(draftGroup?.textContent).toContain("Switch model");
    expect(findOption(container, "Settle thread")).toBeUndefined();

    act(() => {
      findOption(container, "Switch model")!.click();
    });
    expect(mocks.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    expect(mocks.onOpenModelPicker).toHaveBeenCalledTimes(1);
  });

  it("uses Move thread to active for settled threads", () => {
    const settledMocks = renderPalette(makeThreadShell("thread-settled", { settledAt: T0 }));
    expect(findOption(container, "Settle thread")).toBeUndefined();

    act(() => {
      findOption(container, "Move thread to active")!.click();
    });
    expect(settledMocks.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.unsettle",
        threadId: "thread-settled",
        reason: "user",
      }),
    );
  });

  it("toggles the run control bar through the store instead of dispatching a synthetic Alt+T keydown", () => {
    const keydownSpy = vi.fn();
    window.addEventListener("keydown", keydownSpy);
    try {
      const mocks = renderPalette(makeThreadShell("thread-1"), {
        projection: makeProjectionWithPlan("thread-1"),
      });
      const option = findOption(container, "Toggle Run Control Bar")!;
      expect(option.getAttribute("aria-disabled")).not.toBe("true");
      act(() => {
        findOption(container, "Toggle Run Control Bar")!.click();
      });
      expect(mocks.toggleRunControlBar).toHaveBeenCalledWith("thread-1");
      expect(mocks.setCommandPaletteOpen).toHaveBeenCalledWith(false);
      expect(keydownSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", keydownSpy);
    }
  });

  it("opens the inbox and enables Return to Interrupted Work after a jump", () => {
    const thread = makeThreadShell("thread-1");
    renderPalette(thread);
    const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const search = (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    search("return to interrupted work");
    expect(findOption(container, "Return to Interrupted Work")?.getAttribute("aria-disabled")).toBe(
      "true",
    );

    search("attention inbox");
    act(() => findOption(container, "Open Attention Inbox")!.click());
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    expect(useCockpitStore.getState().attentionReturnPoint?.detour).toBe("triage");

    search("return to interrupted work");
    const returnAction = findOption(container, "Return to Interrupted Work")!;
    expect(returnAction.getAttribute("aria-disabled")).not.toBe("true");
    act(() => returnAction.click());
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });

  it("disables Toggle Run Control Bar when the active thread has no visible task list", () => {
    const mocks = renderPalette(makeThreadShell("thread-1"));
    const option = findOption(container, "Toggle Run Control Bar")!;
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.textContent).toContain("No task list");
    act(() => {
      option.click();
    });
    expect(mocks.toggleRunControlBar).not.toHaveBeenCalled();
  });

  it("links the combobox to the highlighted option via aria-activedescendant", () => {
    renderPalette(makeThreadShell("thread-1"));
    const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const listbox = container.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-expanded")).toBe("true");

    const activeOptionId = () => input.getAttribute("aria-activedescendant");
    const selectedOption = () => listbox.querySelector('[role="option"][aria-selected="true"]');
    expect(activeOptionId()).toBe(selectedOption()?.id);
    const firstId = activeOptionId();

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(activeOptionId()).not.toBe(firstId);
    expect(activeOptionId()).toBe(selectedOption()?.id);
    expect(document.getElementById(activeOptionId()!)).toBe(selectedOption());
  });

  it("ignores Enter while an IME composition is active", () => {
    const onStartDraft = vi.fn();
    renderPalette(makeThreadShell("thread-1"));
    act(() => {
      root.render(<CommandPalette onStartDraft={onStartDraft} onOpenModelPicker={vi.fn()} />);
    });
    const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    expect(input.getAttribute("aria-activedescendant")).toBe(
      findOption(container, "New thread")?.id,
    );

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }),
      );
    });
    expect(onStartDraft).not.toHaveBeenCalled();

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onStartDraft).toHaveBeenCalledTimes(1);
  });
});

describe("CommandPalette search and routing", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("CommandPalette filters quick actions, debounces orchestration.searchThreads for settled threads, and selects on Enter", async () => {
    vi.useFakeTimers();
    const selectThread = vi.fn();
    const setCommandPaletteOpen = vi.fn();
    const onStartDraft = vi.fn();
    const cursor = { messages: 50, offset: 0, titles: false };
    const searchThreads = vi
      .fn()
      .mockResolvedValueOnce({ matches: [], incomplete: true, nextCursor: cursor })
      .mockResolvedValue({
        matches: [
          {
            threadId: "thread-settled-99",
            projectId: "proj-1",
            source: "assistant",
            snippet: "Migrated <script>alert(1)</script> settled auth pipeline",
            messageCreatedAt: FIXTURE_T0,
          },
        ],
        threads: [
          makeThreadShell("thread-settled-99", {
            title: "Auth migration archive",
            settledAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
          }),
        ],
      });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": fixtureMakeProject() },
      threadsById: {
        "thread-active-1": makeThreadShell("thread-active-1", {
          title: "Active feature build",
          updatedAt: T1,
        }),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "thread-active-1",
      commandPaletteOpen: true,
      selectThread,
      setCommandPaletteOpen,
      searchThreads,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={onStartDraft} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commands and threads"]',
    );
    expect(input).not.toBeNull();
    expect(container.textContent).toContain("Toggle Fleet Rail");
    expect(container.textContent).toContain("New thread");

    // Filter to a quick action and verify live filtering.
    act(() => {
      setNativeValue(input!, "Council");
    });
    expect(container.textContent).toContain("Toggle Council Compare");
    expect(container.textContent).not.toContain("Refresh Providers");

    // Query for a settled thread not present in local active shell state.
    act(() => {
      setNativeValue(input!, "migration");
    });
    expect(searchThreads).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(searchThreads).toHaveBeenCalledWith({ query: "migration", limit: 25 });
    expect(container.textContent).toContain("Search incomplete");
    const more = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Continue search",
    );
    await act(async () => more!.click());
    expect(searchThreads).toHaveBeenLastCalledWith({ query: "migration", limit: 25, cursor });
    expect(container.textContent).not.toContain("Continue search");
    expect(container.textContent).toContain("Auth migration archive");
    expect(container.textContent).toContain("settled");
    expect(container.querySelector("script")).toBeNull();

    // Press Enter to select the matched settled thread.
    const dialogHost = container.firstElementChild as HTMLElement;
    act(() => {
      dialogHost.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });

    expect(selectThread).toHaveBeenCalledWith("thread-settled-99");
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("CommandPalette enforces [2..200] remote query bounds, forwards olderSettledBefore, and prevents stale remote results from executing on Enter", async () => {
    vi.useFakeTimers();
    const selectThread = vi.fn();
    const setCommandPaletteOpen = vi.fn();
    const searchThreads = vi.fn().mockResolvedValue({
      matches: [
        {
          threadId: "thread-stale-remote",
          projectId: "proj-1",
          source: "assistant",
          snippet: "Matched old query alpha",
          messageCreatedAt: FIXTURE_T0,
        },
      ],
      threads: [
        makeThreadShell("thread-stale-remote", {
          title: "Alpha remote match",
          settledAt: FIXTURE_T0,
          updatedAt: FIXTURE_T0,
        }),
      ],
    });

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": fixtureMakeProject() },
      olderSettled: {
        asOfSequence: 1,
        before: FIXTURE_T0,
        counts: [{ projectId: "proj-1", count: 5 }],
      },
      threadsById: {},
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: null,
      commandPaletteOpen: true,
      selectThread,
      setCommandPaletteOpen,
      searchThreads,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commands and threads"]',
    )!;

    // 1-char query must NOT trigger remote searchThreads.
    act(() => {
      setNativeValue(input, "a");
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(searchThreads).not.toHaveBeenCalled();

    // 250-char query is capped to 200 chars and forwards olderSettledBefore.
    const longQuery = "q".repeat(250);
    act(() => {
      setNativeValue(input, longQuery);
    });
    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(searchThreads).toHaveBeenCalledTimes(1);
    expect(searchThreads).toHaveBeenCalledWith({
      query: "q".repeat(200),
      limit: 25,
      olderSettledBefore: FIXTURE_T0,
    });
    expect(container.textContent).toContain("Alpha remote match");

    // Typing a new query immediately hides stale remote matches so pressing Enter NEVER opens them.
    act(() => {
      setNativeValue(input, "zzzz-no-match");
    });
    expect(container.textContent).not.toContain("Alpha remote match");
    const dialogHost = container.firstElementChild as HTMLElement;
    act(() => {
      dialogHost.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(selectThread).not.toHaveBeenCalled();
  });

  it("CommandPalette routes settings/project actions, passes selectedProjectFilterId on New thread, avoids half-tile double-toggle, and restores focus", () => {
    const onStartDraft = vi.fn();
    const openAddProjectModal = vi.fn();
    const openSettingsModal = vi.fn();

    const shell = {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-scoped": fixtureMakeProject({ id: "proj-scoped", title: "Scoped Project" }),
      },
      threadsById: {
        "thread-1": makeThreadShell("thread-1", { projectId: "proj-scoped" }),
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
    };

    const launcher = document.createElement("button");
    launcher.textContent = "Launcher";
    document.body.appendChild(launcher);
    launcher.focus();
    expect(document.activeElement).toBe(launcher);

    try {
      setWindowWidth(1250);
      useCockpitStore.setState({
        shell,
        activeThreadId: "thread-1",
        selectedProjectFilterId: "proj-scoped",
        subagentTelemetryByKey,
        halfTileMode: "orchestrate",
        commandPaletteOpen: true,
        openAddProjectModal,
        openSettingsModal,
      });

      act(() => {
        root.render(<CommandPalette onStartDraft={onStartDraft} />);
      });

      const clickAction = (label: string) => {
        const option = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes(label),
        ) as HTMLButtonElement | undefined;
        expect(option, `expected palette action ${label}`).toBeDefined();
        act(() => {
          option!.click();
        });
      };

      clickAction("New thread");
      expect(onStartDraft).toHaveBeenCalledWith("proj-scoped");

      clickAction("Add project");
      expect(openAddProjectModal).toHaveBeenCalledTimes(1);

      clickAction("Open Settings");
      expect(openSettingsModal).toHaveBeenCalledWith("general");
      clickAction("Configure Providers");
      expect(openSettingsModal).toHaveBeenCalledWith("providers");
      clickAction("Keyboard Shortcuts");
      expect(openSettingsModal).toHaveBeenCalledWith("keybindings");
      clickAction("ClaudeVille Bridge");
      expect(openSettingsModal).toHaveBeenCalledWith("bridge");

      // Wave 2C double-toggle regression: at 1250px with no inspected child, Toggle Half-Tile Split enters inspect cleanly.
      expect(useCockpitStore.getState().inspectedChild.target).toBeNull();
      clickAction("Toggle Half-Tile Split");
      expect(useCockpitStore.getState().inspectedChild.target?.key).toBe("child-1");
      expect(useCockpitStore.getState().halfTileMode).toBe("inspect");

      // Unmounting CommandPalette restores focus back to the launcher.
      act(() => {
        root.render(null);
      });
      expect(document.activeElement).toBe(launcher);
    } finally {
      launcher.remove();
    }
  });
});

describe("CommandPalette Fleet toggle", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("at 900px with active children and explicit fleet state undefined, CommandPalette Toggle Fleet Rail opens Fleet on the VERY FIRST press and StreamHeader toggles via setFleetRailOpen", () => {
    const threadId = "thread-toggle-900";
    const setFleetRailOpen = vi.fn();
    const setCommandPaletteOpen = vi.fn();

    setWindowWidth(900);
    useCockpitStore.setState({
      activeThreadId: threadId,
      fleetOpenByThreadId: {},
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": fixtureMakeProject() },
        threadsById: {
          [threadId]: makeAutoShell(threadId, { activeSubagentCount: 2 }),
        },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId,
        projection: makeAutoProjection(threadId),
      },
      subagentTelemetryByKey: {
        "child-a": makeTelemetryEntry({
          key: "child-a",
          subagentId: "sub-a",
          owningThreadId: threadId,
        }),
        "child-b": makeTelemetryEntry({
          key: "child-b",
          subagentId: "sub-b",
          owningThreadId: threadId,
        }),
      },
      setFleetRailOpen,
      setCommandPaletteOpen,
    });

    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const toggleFleetOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
    ).find((btn) => btn.textContent?.includes("Toggle Fleet Rail"));
    expect(toggleFleetOption).toBeDefined();

    act(() => {
      toggleFleetOption!.click();
    });

    expect(setFleetRailOpen).toHaveBeenCalledTimes(1);
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);
    expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);

    // StreamHeader standalone (no fleetVisible prop) uses the exact same shared helper at 900px.
    setFleetRailOpen.mockClear();
    act(() => {
      root.render(<StreamHeader />);
    });
    const headerFleetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle Fleet Rail (Ctrl+D)"]',
    )!;
    expect(headerFleetBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      headerFleetBtn.click();
    });
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);
  });
});

describe("CommandPalette GHOST//CMD operator verbs", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  const THREAD_ID = "thread-ops";
  const NOW_MS = T0_MS + 60 * 60_000;

  beforeEach(() => {
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function operatorSpies() {
    const spies = {
      selectThread: vi.fn(),
      setFleetRailOpen: vi.fn(),
      inspectSubagent: vi.fn(),
      setActiveLens: vi.fn(),
      jumpToAttention: vi.fn(),
      requestFocusNeedsYou: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setSelectedWaveIdForThread: vi.fn(),
      updateThreadDraft: vi.fn(),
      openInEditor: vi.fn().mockResolvedValue(undefined),
      dispatchCommand: vi.fn().mockResolvedValue({ sequence: 1 }),
      stopSubagentWave: vi.fn().mockResolvedValue({ stopped: ["sub-a"], failed: [] }),
      launchThread: vi.fn(async () => ({}) as never),
    };
    useCockpitStore.setState(spies);
    return spies;
  }

  function seed(
    options: {
      readonly threads?: ReadonlyArray<WireOrchestrationV2ThreadShell>;
      readonly telemetry?: ReadonlyArray<WireSubagentTelemetryEntry>;
      readonly projection?: WireOrchestrationV2ThreadProjection | null;
      readonly inspectedProjection?: WireOrchestrationV2ThreadProjection | null;
      readonly settings?: WireServerSettings | null;
    } = {},
  ) {
    const threads = options.threads ?? [makeThreadShell(THREAD_ID, { title: "Ops mission" })];
    const inspectedProjection = options.inspectedProjection ?? null;
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": fixtureMakeProject() },
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThreadId: THREAD_ID,
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: THREAD_ID,
        projection: options.projection ?? null,
      },
      inspectedChild: {
        target:
          inspectedProjection === null
            ? null
            : {
                key: inspectedProjection.thread.id,
                owningThreadId: THREAD_ID,
                subagentId: "sub-inspected",
                childThreadId: inspectedProjection.thread.id,
                origin: "app_owned",
              },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: inspectedProjection?.thread.id ?? null,
          projection: inspectedProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
      subagentTelemetryByKey: Object.fromEntries(
        (options.telemetry ?? []).map((entry) => [entry.key, entry]),
      ),
      settings: options.settings ?? null,
      selectedProjectFilterId: null,
      commandPaletteOpen: true,
    });
  }

  function mount(onStartDraft = vi.fn()) {
    act(() => {
      root.render(<CommandPalette onStartDraft={onStartDraft} />);
    });
    return onStartDraft;
  }

  const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const type = (value: string) => act(() => setNativeValue(input(), value));
  const options = () => Array.from(container.querySelectorAll<HTMLElement>('[role="option"]'));
  const press = (key: string, init: KeyboardEventInit = {}) =>
    act(() => {
      input().dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      );
    });
  const flush = () =>
    act(async () => {
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
    });

  function seat(
    key: string,
    overrides: Partial<Omit<WireSubagentTelemetryEntry, "supersedes">> = {},
  ): WireSubagentTelemetryEntry {
    return makeTelemetryEntry(
      { key, subagentId: `sub-${key}`, owningThreadId: THREAD_ID, ...overrides },
      NOW_MS - 60_000,
    );
  }

  it("@ indexes live seats with phase stamps, tapes, and tokens, and Enter or Alt+Enter jump to the seat", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", {
          title: "Auth reviewer",
          phase: "tool_running",
          activeToolName: "grep",
          tokenUsage: { totalTokens: 12_400 },
          cwd: "/work/seat-a",
        }),
        seat("b", {
          title: "Gatekeeper",
          pendingActions: [
            {
              kind: "approval",
              summary: "Run tests",
              targetThreadId: "sub-b",
              audience: "operator",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
        seat("c", { title: "Stalled scout", lastTurnActivityAtMs: NOW_MS - 5 * 60_000 }),
      ],
    });
    mount();

    // The empty palette keeps New thread first and adds a live seat section below.
    expect(container.querySelector('[role="group"][aria-label="Live Seats"]')).not.toBeNull();
    expect(input().getAttribute("aria-activedescendant")).toBe(
      options().find((option) => option.textContent?.includes("New thread"))?.id,
    );

    type("@");
    const rows = options();
    expect(rows.map((row) => row.getAttribute("data-palette-kind"))).toEqual([
      "seat",
      "seat",
      "seat",
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("TOOL_RUN · grep");
    expect(text).toContain("GATE");
    expect(text).toContain("FLATLINE");
    expect(text).toContain("12.4k tok");
    expect(container.querySelectorAll('svg[aria-label*="activity tape"]')).toHaveLength(3);
    expect(container.querySelector('svg[data-stalled="true"]')).not.toBeNull();

    type("@auth");
    expect(options()).toHaveLength(1);
    press("Enter", { altKey: true });
    expect(spies.openInEditor).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/work/seat-a" }),
    );
    expect(spies.inspectSubagent).not.toHaveBeenCalled();

    press("Enter");
    expect(spies.selectThread).toHaveBeenCalledWith(THREAD_ID);
    expect(spies.inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "a", owningThreadId: THREAD_ID, subagentId: "sub-a" }),
    );
    expect(spies.setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("excludes parent-targeted child questions from seat GATE stamps and wave GATE counts", () => {
    operatorSpies();
    const waveId = "run-1:wave-audience";
    seed({
      threads: [
        makeThreadShell(THREAD_ID, { title: "Audience host" }),
        makeThreadShell("child-parent-q", {
          title: "Child asking parent",
          pendingOperatorActions: [],
          pendingOperatorActionCount: 0,
        }),
        makeThreadShell("child-op-approval", {
          title: "Child awaiting operator",
          pendingOperatorActions: [
            {
              kind: "approval",
              id: "req-op",
              summary: "Run deploy",
              createdAt: FIXTURE_T0,
            },
          ],
          pendingOperatorActionCount: 1,
        }),
      ],
      telemetry: [
        seat("parent-q", {
          title: "Parent question seat",
          waveId,
          rosterName: "Audience Wave",
          childThreadId: "child-parent-q",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "question",
              summary: "Clarify parent brief",
              targetThreadId: "child-parent-q",
              audience: "parent",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
        seat("op-approval", {
          title: "Operator approval seat",
          waveId,
          rosterName: "Audience Wave",
          childThreadId: "child-op-approval",
          phase: "awaiting_approval",
          pendingActions: [
            {
              kind: "approval",
              summary: "Run deploy",
              targetThreadId: "child-op-approval",
              audience: "operator",
              awaitingSinceMs: T0_MS,
            },
          ],
        }),
      ],
    });
    mount();

    type("@");
    const seatRows = options();
    const parentRow = seatRows.find((row) => row.textContent?.includes("Parent question seat"))!;
    const operatorRow = seatRows.find((row) =>
      row.textContent?.includes("Operator approval seat"),
    )!;
    expect(parentRow.textContent).not.toContain("GATE");
    expect(operatorRow.textContent).toContain("GATE");

    // Wave GATE count counts only the 1 operator-targeted seat, not the parent-targeted question.
    type("#");
    const waveRow = options().find((row) => row.textContent?.includes("Audience Wave"))!;
    expect(waveRow.textContent).toContain("GATE 1");
    expect(waveRow.textContent).not.toContain("GATE 2");
  });

  it("excludes paused seats with stale awaiting_approval from wave GATE counts", () => {
    operatorSpies();
    const waveId = "run-1:wave-paused-gate";
    seed({
      threads: [
        makeThreadShell(THREAD_ID, { title: "Paused wave host" }),
        makeThreadShell("child-paused-workstate", { title: "Paused workState child" }),
        makeThreadShell("child-paused-lifecycle", { title: "Paused lifecycle child" }),
      ],
      telemetry: [
        seat("paused-workstate", {
          title: "Paused workState seat",
          waveId,
          rosterName: "Paused Gate Wave",
          childThreadId: "child-paused-workstate",
          phase: "awaiting_approval",
          workState: "paused",
        }),
        seat("paused-lifecycle", {
          title: "Paused lifecycle seat",
          waveId,
          rosterName: "Paused Gate Wave",
          childThreadId: "child-paused-lifecycle",
          phase: "awaiting_approval",
          lifecycle: { phase: "paused", atMs: T0_MS },
        }),
      ],
    });
    mount();

    type("#");
    const waveRow = options().find((row) => row.textContent?.includes("Paused Gate Wave"))!;
    expect(waveRow).toBeDefined();
    expect(waveRow.textContent).not.toContain("GATE");
  });

  it("!ap lists approvals with hazard rails, inline-approves only verified plain requests, and routes secrets to Triage", async () => {
    const spies = operatorSpies();
    const request: WireOrchestrationV2RuntimeRequest = {
      kind: "command",
      id: "req-1",
      createdAt: FIXTURE_T0,
      status: "pending",
      nodeId: "node-1",
      providerTurnId: null,
      nativeRequestRef: null,
      responseCapability: { type: "live", providerSessionId: "session-1" },
      resolvedAt: null,
    };
    const approvalItem = (warning?: string): WireOrchestrationV2ApprovalRequestTurnItem => ({
      type: "approval_request",
      id: "item-1",
      runId: null,
      status: "waiting",
      startedAt: FIXTURE_T0,
      updatedAt: FIXTURE_T0,
      threadId: THREAD_ID,
      title: "Run npm test",
      requestId: "req-1",
      nodeId: "node-1",
      providerTurnId: null,
      providerThreadId: null,
      completedAt: null,
      ordinal: 1,
      nativeItemRef: null,
      parentItemId: null,
      requestKind: "command",
      options: [
        { decision: "accept", label: "Approve", ...(warning ? { warning } : {}) },
        { decision: "decline", label: "Deny" },
      ],
    });
    const threads = [
      makeThreadShell(THREAD_ID, {
        title: "Ops mission",
        pendingRuntimeRequest: { kind: "command", id: "req-1", createdAt: FIXTURE_T0 },
      }),
      makeThreadShell("thread-other", {
        title: "Other mission",
        pendingRuntimeRequest: { kind: "command", id: "req-2", createdAt: T1 },
      }),
      makeThreadShell("thread-secret", {
        title: "Vault mission",
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          { kind: "secret", id: "sec-1", summary: "Needs API token", createdAt: T1 },
        ],
      }),
    ];
    seed({
      threads,
      projection: makeProjection(THREAD_ID, {
        runtimeRequests: [request],
        turnItems: [approvalItem()],
      }),
    });
    mount();

    type("!ap");
    const rows = options();
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.className.includes("ghost-cmd-hazard"))).toBe(true);
    const approveButtons = container.querySelectorAll('button[aria-label^="Approve "]');
    expect(approveButtons).toHaveLength(1);
    // Inline actions are siblings of the option, never interactive descendants of it.
    expect(
      container.querySelectorAll('[role="option"] button, [role="option"] [role="button"]'),
    ).toHaveLength(0);
    expect(approveButtons[0]!.closest('[role="option"]')).toBeNull();
    expect(approveButtons[0]!.closest('[role="listbox"]')).not.toBeNull();
    expect(approveButtons[0]!.textContent).toContain("[ Ctrl+Shift+A ]");
    expect(container.querySelector('button[aria-label^="Deny "]')?.textContent).toContain(
      "[ Ctrl+Shift+D ]",
    );
    expect(rows[0]?.getAttribute("aria-keyshortcuts")).toBe(
      "Control+Shift+A Control+Shift+D Alt+Y Alt+D",
    );
    expect(rows[1]?.textContent).toContain("TRIAGE");
    expect(rows.find((row) => row.textContent?.includes("Needs API token"))?.dataset.tone).toBe(
      "critical",
    );

    await act(async () => {
      (approveButtons[0] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(spies.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: THREAD_ID,
        requestId: "req-1",
        decision: "accept",
      }),
    );
    expect(spies.setCommandPaletteOpen).not.toHaveBeenCalled();

    type("!ap token");
    expect(options()).toHaveLength(1);
    press("Enter");
    // Triage must open on this exact secret, not the oldest item in the queue.
    expect(spies.setActiveLens).toHaveBeenCalledWith("triage");
    expect(spies.selectThread).toHaveBeenCalledWith("thread-secret", { keepLens: true });
    expect(spies.requestFocusNeedsYou).toHaveBeenCalledWith({
      requestId: "sec-1",
      childKey: null,
      sourceAction: { threadId: "thread-secret", kind: "secret" },
    });
    const [lensOrder] = spies.setActiveLens.mock.invocationCallOrder;
    const [selectOrder] = spies.selectThread.mock.invocationCallOrder;
    const [focusOrder] = spies.requestFocusNeedsYou.mock.invocationCallOrder;
    expect(lensOrder).toBeLessThan(selectOrder!);
    expect(selectOrder).toBeLessThan(focusOrder!);
    expect(spies.jumpToAttention).not.toHaveBeenCalled();

    // A non-inline approval on another thread hands off the same way.
    type("!ap other");
    press("Enter");
    expect(spies.selectThread).toHaveBeenLastCalledWith("thread-other", { keepLens: true });
    expect(spies.requestFocusNeedsYou).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: "req-2" }),
    );

    // A warned option never gets inline controls.
    act(() => {
      useCockpitStore.setState({
        activeThread: {
          ...createInitialActiveThreadState(),
          synchronized: true,
          threadId: THREAD_ID,
          projection: makeProjection(THREAD_ID, {
            runtimeRequests: [request],
            turnItems: [approvalItem("Runs with network access")],
          }),
        },
      });
    });
    type("!");
    expect(container.querySelectorAll('button[aria-label^="Approve "]')).toHaveLength(0);
  });

  it("!ap withholds inline decisions while the approval's root is still catching up", async () => {
    const spies = operatorSpies();
    const approvalOf = (threadId: string) =>
      makeProjection(threadId, {
        runtimeRequests: [
          {
            id: `req-${threadId}`,
            kind: "command",
            createdAt: FIXTURE_T0,
            status: "pending",
            nodeId: "node-1",
            providerTurnId: null,
            nativeRequestRef: null,
            responseCapability: { type: "live", providerSessionId: "session-1" },
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            type: "approval_request",
            id: `item-${threadId}`,
            runId: null,
            status: "waiting",
            startedAt: FIXTURE_T0,
            updatedAt: FIXTURE_T0,
            threadId,
            title: `Run for ${threadId}`,
            requestId: `req-${threadId}`,
            nodeId: "node-1",
            providerTurnId: null,
            providerThreadId: null,
            completedAt: null,
            ordinal: 1,
            nativeItemRef: null,
            parentItemId: null,
            requestKind: "command",
          },
        ],
      });
    const pendingRuntimeRequest = (id: string) => ({
      kind: "command" as const,
      id: `req-${id}`,
      createdAt: FIXTURE_T0,
    });
    seed({
      threads: [
        makeThreadShell(THREAD_ID, { pendingRuntimeRequest: pendingRuntimeRequest(THREAD_ID) }),
        makeThreadShell("child-1", {
          lineage: {
            parentThreadId: THREAD_ID,
            relationshipToParent: "subagent",
            rootThreadId: THREAD_ID,
          },
          pendingRuntimeRequest: pendingRuntimeRequest("child-1"),
        }),
      ],
      projection: approvalOf(THREAD_ID),
      inspectedProjection: approvalOf("child-1"),
    });
    mount();
    type("!ap");
    const approves = () => [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Approve "]'),
    ];
    const setSync = (sync: { readonly synchronized: boolean; readonly warming: boolean }) =>
      useCockpitStore.setState((state) => ({ activeThread: { ...state.activeThread, ...sync } }));
    expect(approves()).toHaveLength(2);

    // A click can land after the store changes and before React repaints.
    const stale = approves();
    await act(async () => {
      setSync({ synchronized: false, warming: true });
      for (const button of stale) button.click();
    });
    expect(approves()).toHaveLength(0);
    expect(spies.dispatchCommand).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().lastError).toBeNull();

    // A plain reconnect leaves only the root's own details unproven.
    act(() => setSync({ synchronized: false, warming: false }));
    expect(approves()).toHaveLength(1);
    act(() => setSync({ synchronized: true, warming: false }));
    expect(approves()).toHaveLength(2);
  });

  it("ctx ranks threads with known context usage on an LED meter", () => {
    operatorSpies();
    seed({
      projection: makeProjection(THREAD_ID, {
        providerThreads: [
          {
            contextUsage: { usedTokens: 142_000, maxTokens: 200_000 },
          } as unknown as WireOrchestrationV2ThreadProjection["providerThreads"][number],
        ],
      }),
    });
    mount();

    type("ctx");
    const rows = options();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("142k/200k");
    expect(rows[0]?.textContent).toContain("71%");
    expect(rows[0]?.querySelector('[role="meter"]')).not.toBeNull();
  });

  it(">roster pins recently used rosters, prefills a mission draft, and dispatches inline prompts", async () => {
    const spies = operatorSpies();
    const rosters: ReadonlyArray<WireTeamRoster> = [
      {
        id: "review-squad",
        name: "Review Squad",
        keywords: ["review", "audit"],
        seats: [{ id: "s1", count: 2 }, { id: "s2" }],
      },
      { id: "ship-crew", name: "Ship Crew", keywords: ["ship"], seats: [{ id: "s1" }] },
    ];
    seed({
      telemetry: [seat("a", { rosterName: "Ship Crew" })],
      settings: {
        defaultRuntimeMode: "auto",
        teamRosters: rosters,
      } as unknown as WireServerSettings,
    });
    const onStartDraft = mount();

    type(">roster");
    const rows = options();
    expect(rows.map((row) => row.getAttribute("data-palette-kind"))).toEqual(["roster", "roster"]);
    expect(rows[0]?.textContent).toContain("Ship Crew");
    expect(rows[0]?.textContent).toContain("RECENT");
    expect(rows[1]?.textContent).toContain("3 seats");

    act(() => rows[1]!.click());
    expect(spies.updateThreadDraft).toHaveBeenCalledWith(
      NEW_THREAD_DRAFT_KEY,
      expect.any(Function),
    );
    const updater = spies.updateThreadDraft.mock.lastCall?.[1] as (draft: {
      readonly text: string;
    }) => { readonly text: string };
    expect(updater({ text: "" }).text).toBe("review: ");
    expect(onStartDraft).toHaveBeenCalledWith("proj-1");

    type(">roster review: fix the auth flow");
    expect(options()).toHaveLength(1);
    expect(options()[0]?.textContent).toContain("Dispatch Review Squad");
    press("Enter");
    await flush();
    expect(spies.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "review: fix the auth flow", attachments: [] },
      }),
      expect.objectContaining({
        activeLens: expect.any(String),
        activeThreadId: useCockpitStore.getState().activeThreadId,
      }),
    );
  });

  it("/ indexes working-set files, flags multi-seat write collisions, and jumps to the live writer", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", {
          cwd: "/repo",
          workingSet: [
            { path: "src/auth.ts", op: "edit", at: T0_MS + 1, source: "push" },
            { path: "README.md", op: "read", at: T0_MS, source: "push" },
          ],
        }),
        seat("b", {
          cwd: "/repo",
          workingSet: [{ path: "./src/auth.ts", op: "write", at: T0_MS + 2, source: "push" }],
        }),
      ],
    });
    mount();

    type("/");
    const rows = options();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("src/auth.ts");
    expect(rows[0]?.textContent).toContain("COLLISION");
    expect(rows[1]?.textContent).toContain("README.md");
    expect(rows[1]?.textContent).not.toContain("COLLISION");

    type("/auth");
    press("Enter");
    expect(spies.inspectSubagent).toHaveBeenCalledWith(expect.objectContaining({ key: "b" }));
  });

  it("@ shares Triage's wait verdict: thread waits and background tasks never read as FLATLINE", () => {
    operatorSpies();
    const quietSince = NOW_MS - 5 * 60_000;
    seed({
      threads: [
        makeThreadShell(THREAD_ID, { title: "Ops mission" }),
        makeThreadShell("child-wait", { blockedOnThreadWait: true }),
        makeThreadShell("child-bg", {
          pendingBackgroundTasks: [
            { taskId: "bg-1" } as unknown as NonNullable<
              WireOrchestrationV2ThreadShell["pendingBackgroundTasks"]
            >[number],
          ],
        }),
      ],
      telemetry: [
        seat("wait", {
          title: "Waiter",
          childThreadId: "child-wait",
          lastTurnActivityAtMs: quietSince,
        }),
        seat("bg", {
          title: "Backgrounder",
          childThreadId: "child-bg",
          lastTurnActivityAtMs: quietSince,
        }),
        // Four quiet minutes is under the shared 5-minute threshold, and an active command gets 15m.
        seat("short", { title: "Short pause", lastTurnActivityAtMs: NOW_MS - 4 * 60_000 }),
        seat("tests", {
          title: "Running tests",
          phase: "tool_running",
          activeToolName: "command_execution",
          lastTurnActivityAtMs: NOW_MS - 10 * 60_000,
        }),
        seat("hung", { title: "Hung seat", lastTurnActivityAtMs: quietSince }),
      ],
    });
    mount();

    type("@");
    const rowText = (title: string) =>
      options().find((row) => row.textContent?.includes(title))?.textContent ?? "";
    expect(rowText("Waiter")).toContain("THREAD WAIT");
    expect(rowText("Waiter")).not.toContain("FLATLINE");
    expect(rowText("Backgrounder")).toContain("1 BG TASK");
    expect(rowText("Backgrounder")).not.toContain("FLATLINE");
    expect(rowText("Short pause")).not.toContain("FLATLINE");
    expect(rowText("Running tests")).not.toContain("FLATLINE");
    expect(rowText("Hung seat")).toContain("FLATLINE 5m");
    expect(container.querySelectorAll('svg[data-stalled="true"]')).toHaveLength(1);
  });

  it("ages flatline stamps on a coarse clock that runs only while the palette is open", () => {
    vi.useFakeTimers({ now: NOW_MS });
    operatorSpies();
    seed({
      telemetry: [
        seat("edge", { title: "Edge seat", lastTurnActivityAtMs: NOW_MS - 290_000 }),
        seat("late", { title: "Late seat", lastTurnActivityAtMs: NOW_MS - 220_000 }),
      ],
    });
    mount();
    const rowText = (title: string) =>
      options().find((row) => row.textContent?.includes(title))?.textContent ?? "";

    type("@");
    expect(rowText("Edge seat")).not.toContain("FLATLINE");
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(rowText("Edge seat")).toContain("FLATLINE 5m");
    expect(rowText("Late seat")).not.toContain("FLATLINE");

    // Closed: the clock stops, so the late seat's stamp does not age.
    act(() => useCockpitStore.setState({ commandPaletteOpen: false }));
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(rowText("Late seat")).not.toContain("FLATLINE");

    act(() => useCockpitStore.setState({ commandPaletteOpen: true }));
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(rowText("Late seat")).toContain("FLATLINE 6m");
  });

  it("/ keeps write evidence across later reads so two live editors in one checkout still collide", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", {
          cwd: "/repo",
          workingSet: [
            { path: "src/auth.ts", op: "edit", at: T0_MS + 1, source: "push" },
            { path: "src/auth.ts", op: "read", at: T0_MS + 5, source: "push" },
          ],
        }),
        seat("b", {
          cwd: "/repo",
          workingSet: [
            { path: "src/auth.ts", op: "write", at: T0_MS + 2, source: "push" },
            { path: "src/auth.ts", op: "read", at: T0_MS + 6, source: "push" },
          ],
        }),
        seat("c", {
          cwd: "/elsewhere",
          workingSet: [
            { path: "src/other.ts", op: "edit", at: T0_MS + 1, source: "push" },
            { path: "src/other.ts", op: "read", at: T0_MS + 3, source: "push" },
          ],
        }),
        seat("d", {
          cwd: "/repo",
          workingSet: [{ path: "src/other.ts", op: "edit", at: T0_MS + 2, source: "push" }],
        }),
        seat("r", {
          cwd: "/repo",
          workingSet: [{ path: "src/auth.ts", op: "read", at: T0_MS + 9, source: "push" }],
        }),
      ],
    });
    mount();

    type("/auth");
    const auth = options()[0]!;
    expect(auth.textContent).toContain("COLLISION");
    // The display op is still the latest touch.
    expect(auth.textContent).toContain("READ");
    press("Enter");
    // The latest toucher only read; the jump goes to a live writer.
    expect(spies.inspectSubagent).toHaveBeenCalledWith(expect.objectContaining({ key: "b" }));

    // Writers in different checkouts do not collide.
    type("/other");
    expect(options()[0]?.textContent).not.toContain("COLLISION");
  });

  it("!ap answers the highlighted inline approval with Ctrl+Shift+A and Ctrl+Shift+D, ignoring repeats and compositions", async () => {
    const spies = operatorSpies();
    const request: WireOrchestrationV2RuntimeRequest = {
      kind: "command",
      id: "req-1",
      createdAt: FIXTURE_T0,
      status: "pending",
      nodeId: "node-1",
      providerTurnId: null,
      nativeRequestRef: null,
      responseCapability: { type: "live", providerSessionId: "session-1" },
      resolvedAt: null,
    };
    const item: WireOrchestrationV2ApprovalRequestTurnItem = {
      type: "approval_request",
      id: "item-1",
      runId: null,
      status: "waiting",
      startedAt: FIXTURE_T0,
      updatedAt: FIXTURE_T0,
      threadId: THREAD_ID,
      title: "Run npm test",
      requestId: "req-1",
      nodeId: "node-1",
      providerTurnId: null,
      providerThreadId: null,
      completedAt: null,
      ordinal: 1,
      nativeItemRef: null,
      parentItemId: null,
      requestKind: "command",
      options: [
        { decision: "accept", label: "Approve" },
        { decision: "decline", label: "Deny" },
      ],
    };
    seed({
      threads: [
        makeThreadShell(THREAD_ID, {
          title: "Ops mission",
          pendingRuntimeRequest: { kind: "command", id: "req-1", createdAt: FIXTURE_T0 },
        }),
        makeThreadShell("thread-other", {
          title: "Other mission",
          pendingRuntimeRequest: { kind: "command", id: "req-2", createdAt: T1 },
        }),
      ],
      projection: makeProjection(THREAD_ID, { runtimeRequests: [request], turnItems: [item] }),
    });
    mount();

    type("!ap");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Approve / Deny");

    // A lens shortcut must not approve the highlighted command, including under a Cyrillic layout.
    press("a", { altKey: true });
    press("а", { altKey: true, code: "KeyA" });
    press("4", { ctrlKey: true, code: "Digit4" });
    expect(spies.setActiveLens).toHaveBeenCalledTimes(3);
    expect(spies.setActiveLens).toHaveBeenCalledWith("triage");
    expect(spies.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    spies.setCommandPaletteOpen.mockClear();
    press("y", { altKey: true, isComposing: true });
    press("y", { altKey: true, repeat: true });
    expect(spies.dispatchCommand).not.toHaveBeenCalled();

    press("а", { ctrlKey: true, shiftKey: true, code: "KeyA" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(1);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: THREAD_ID,
        requestId: "req-1",
        decision: "accept",
      }),
    );

    press("D", { ctrlKey: true, shiftKey: true, code: "KeyD" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: "req-1", decision: "decline" }),
    );
    expect(spies.setCommandPaletteOpen).not.toHaveBeenCalled();

    // A Triage-only row has no inline answer, so Alt+Y does nothing there.
    press("ArrowDown");
    press("y", { altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);
  });

  it("!ap aligns Tab-focused inline approval controls with highlight, refuses focus/highlight mismatch, and returns focus to input on arrows", async () => {
    const spies = operatorSpies();
    const CHILD_ID = "thread-child";
    const makeLiveRequest = (
      id: string,
      createdAt: string,
      kind: "command" | "file-change",
      responseCapability: WireOrchestrationV2RuntimeRequest["responseCapability"] = {
        type: "live",
        providerSessionId: `session-${id}`,
      },
    ): WireOrchestrationV2RuntimeRequest => ({
      kind,
      id,
      createdAt,
      status: "pending",
      nodeId: `node-${id}`,
      providerTurnId: null,
      nativeRequestRef: null,
      responseCapability,
      resolvedAt: null,
    });
    const makeApprovalItem = (
      threadId: string,
      requestId: string,
      title: string,
      requestKind: "command" | "file-change",
    ): WireOrchestrationV2ApprovalRequestTurnItem => ({
      type: "approval_request",
      id: `item-${requestId}`,
      runId: null,
      status: "waiting",
      startedAt: FIXTURE_T0,
      updatedAt: FIXTURE_T0,
      threadId,
      title,
      requestId,
      nodeId: `node-${requestId}`,
      providerTurnId: null,
      providerThreadId: null,
      completedAt: null,
      ordinal: 1,
      nativeItemRef: null,
      parentItemId: null,
      requestKind,
      options: [
        { decision: "accept", label: "Approve" },
        { decision: "decline", label: "Deny" },
      ],
    });
    const reqA = makeLiveRequest("req-a", FIXTURE_T0, "command");
    const reqB = makeLiveRequest("req-b", T1, "file-change");
    const itemA = makeApprovalItem(THREAD_ID, "req-a", "Run unit tests", "command");
    const itemB = makeApprovalItem(CHILD_ID, "req-b", "Edit auth config", "file-change");

    seed({
      threads: [
        makeThreadShell(THREAD_ID, {
          title: "Ops mission",
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            { kind: "approval", id: "req-a", summary: "Run unit tests", createdAt: FIXTURE_T0 },
          ],
          pendingRuntimeRequest: { kind: "command", id: "req-a", createdAt: FIXTURE_T0 },
        }),
        makeThreadShell(CHILD_ID, {
          title: "Auth worker",
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            { kind: "approval", id: "req-b", summary: "Edit auth config", createdAt: T1 },
          ],
          pendingRuntimeRequest: { kind: "file-change", id: "req-b", createdAt: T1 },
        }),
      ],
      projection: makeProjection(THREAD_ID, { runtimeRequests: [reqA], turnItems: [itemA] }),
      inspectedProjection: makeProjection(CHILD_ID, {
        runtimeRequests: [reqB],
        turnItems: [itemB],
      }),
    });
    mount();

    const pressOn = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) =>
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
        );
      });

    type("!ap");
    const rows = options();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[1]?.getAttribute("aria-selected")).toBe("false");

    const approveA = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approve Run unit tests"]',
    )!;
    const denyA = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deny Run unit tests"]',
    )!;
    const approveB = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approve Edit auth config"]',
    )!;
    const denyB = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Deny Edit auth config"]',
    )!;
    expect(approveA).not.toBeNull();
    expect(denyA).not.toBeNull();
    expect(approveB).not.toBeNull();
    expect(denyB).not.toBeNull();

    // Synthetic Alt+Y on B's button while A is highlighted and focus is still in input must refuse to act.
    pressOn(approveB, "y", { code: "KeyY", altKey: true });
    await flush();
    expect(spies.dispatchCommand).not.toHaveBeenCalled();

    // Tabbing/focusing B's Approve button unifies highlight onto B so Alt+Y answers B, never A.
    act(() => {
      approveB.focus();
    });
    expect(document.activeElement).toBe(approveB);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[1]?.id);

    // Repeats and IME compositions on focused B controls must be ignored.
    pressOn(approveB, "y", { code: "KeyY", altKey: true, repeat: true });
    pressOn(approveB, "y", { code: "KeyY", altKey: true, isComposing: true });
    pressOn(approveB, "d", { code: "KeyD", altKey: true, keyCode: 229 });
    await flush();
    expect(spies.dispatchCommand).not.toHaveBeenCalled();

    // Alt+Y (Latin and non-Latin Cyrillic layout) approves B.
    pressOn(approveB, "y", { code: "KeyY", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(1);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: CHILD_ID,
        requestId: "req-b",
        decision: "accept",
      }),
    );

    pressOn(approveB, "з", { code: "KeyY", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "accept" }),
    );

    // Tabbing/focusing B's Deny button keeps highlight on B and Alt+D (Latin and non-Latin) denies B.
    act(() => {
      denyB.focus();
    });
    expect(document.activeElement).toBe(denyB);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

    pressOn(denyB, "d", { code: "KeyD", altKey: true, repeat: true });
    pressOn(denyB, "d", { code: "KeyD", altKey: true, isComposing: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);

    pressOn(denyB, "d", { code: "KeyD", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(3);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "decline" }),
    );

    pressOn(denyB, "д", { code: "KeyD", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(4);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "decline" }),
    );

    // Alt+A (Latin and Cyrillic) from a focused approval button still opens Triage without dispatching.
    pressOn(approveB, "a", { code: "KeyA", altKey: true });
    pressOn(denyB, "а", { code: "KeyA", altKey: true });
    expect(spies.setActiveLens).toHaveBeenCalledTimes(2);
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("triage");
    expect(spies.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(4);

    // If pointer hover moves highlight to A while focus stays on B's button, Alt+Y / Alt+D must refuse to act.
    act(() => {
      approveB.focus();
    });
    act(() => {
      options()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(document.activeElement).toBe(approveB);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    pressOn(approveB, "y", { code: "KeyY", altKey: true });
    pressOn(approveB, "з", { code: "KeyY", altKey: true });
    pressOn(approveB, "d", { code: "KeyD", altKey: true });
    pressOn(approveB, "д", { code: "KeyD", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(4);

    // Arrow navigation after Tab moves highlight and returns focus to the search input.
    act(() => {
      input().focus();
      approveB.focus();
    });
    expect(document.activeElement).toBe(approveB);
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");

    pressOn(approveB, "ArrowUp");
    expect(document.activeElement).toBe(input());
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);

    press("y", { code: "KeyY", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(5);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: THREAD_ID, requestId: "req-a", decision: "accept" }),
    );

    act(() => {
      denyA.focus();
    });
    expect(document.activeElement).toBe(denyA);
    pressOn(denyA, "ArrowDown");
    expect(document.activeElement).toBe(input());
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    press("d", { code: "KeyD", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(6);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "decline" }),
    );

    // Enter after arrow navigation runs the highlighted row (B), not the previously focused Deny button on A.
    press("Enter");
    expect(spies.jumpToAttention).toHaveBeenCalledWith(
      CHILD_ID,
      expect.objectContaining({ requestId: "req-b" }),
    );
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(6);

    // Live-request verification: once B is no longer live, inline controls disappear and shortcuts do not dispatch.
    act(() => {
      const current = useCockpitStore.getState();
      useCockpitStore.setState({
        inspectedChild: {
          ...current.inspectedChild,
          activeThread: {
            ...current.inspectedChild.activeThread,
            projection: makeProjection(CHILD_ID, {
              runtimeRequests: [makeLiveRequest("req-b", T1, "file-change", { type: "message" })],
              turnItems: [itemB],
            }),
          },
        },
      });
    });
    expect(container.querySelector('button[aria-label="Approve Edit auth config"]')).toBeNull();
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    press("y", { code: "KeyY", altKey: true });
    press("d", { code: "KeyD", altKey: true });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(6);
  });

  it("!ap anchors inline highlight across insertion above and suppresses chords on external removal or payload drift until deliberate navigation", async () => {
    const spies = operatorSpies();
    const CHILD_ID = "thread-child";
    const T_EARLY = "2026-11-27T09:59:00.000Z";
    const makeLiveRequest = (
      id: string,
      createdAt: string,
      kind: "command" | "file-change",
    ): WireOrchestrationV2RuntimeRequest => ({
      kind,
      id,
      createdAt,
      status: "pending",
      nodeId: `node-${id}`,
      providerTurnId: null,
      nativeRequestRef: null,
      responseCapability: { type: "live", providerSessionId: `session-${id}` },
      resolvedAt: null,
    });
    const makeApprovalItem = (
      threadId: string,
      requestId: string,
      title: string,
      requestKind: "command" | "file-change",
    ): WireOrchestrationV2ApprovalRequestTurnItem => ({
      type: "approval_request",
      id: `item-${requestId}`,
      runId: null,
      status: "waiting",
      startedAt: FIXTURE_T0,
      updatedAt: FIXTURE_T0,
      threadId,
      title,
      requestId,
      nodeId: `node-${requestId}`,
      providerTurnId: null,
      providerThreadId: null,
      completedAt: null,
      ordinal: 1,
      nativeItemRef: null,
      parentItemId: null,
      requestKind,
      options: [
        { decision: "accept", label: "Approve" },
        { decision: "decline", label: "Deny" },
      ],
    });
    const reqX = makeLiveRequest("req-x", T_EARLY, "command");
    const reqA = makeLiveRequest("req-a", FIXTURE_T0, "command");
    const reqB = makeLiveRequest("req-b", T1, "file-change");
    const itemX = makeApprovalItem(THREAD_ID, "req-x", "Deploy prod build", "command");
    const itemA = makeApprovalItem(THREAD_ID, "req-a", "Run unit tests", "command");
    const itemB = makeApprovalItem(CHILD_ID, "req-b", "Edit auth config", "file-change");

    const setQueue = (
      mainActions: ReadonlyArray<{
        readonly id: string;
        readonly summary: string;
        readonly createdAt: string;
        readonly kind: "command" | "file-change";
      }>,
      childActions: ReadonlyArray<{
        readonly id: string;
        readonly summary: string;
        readonly createdAt: string;
        readonly kind: "command" | "file-change";
      }>,
      mainRequests: ReadonlyArray<WireOrchestrationV2RuntimeRequest>,
      mainItems: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>,
      childRequests: ReadonlyArray<WireOrchestrationV2RuntimeRequest>,
      childItems: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>,
    ) => {
      const firstMain = mainActions[0];
      const firstChild = childActions[0];
      const current = useCockpitStore.getState();
      useCockpitStore.setState({
        shell: {
          ...current.shell,
          threadsById: {
            [THREAD_ID]: makeThreadShell(THREAD_ID, {
              title: "Ops mission",
              pendingOperatorActionCount: mainActions.length,
              pendingOperatorActions: mainActions.map((a) => ({
                kind: "approval",
                id: a.id,
                summary: a.summary,
                createdAt: a.createdAt,
              })),
              pendingRuntimeRequest: firstMain
                ? { kind: firstMain.kind, id: firstMain.id, createdAt: firstMain.createdAt }
                : null,
            }),
            [CHILD_ID]: makeThreadShell(CHILD_ID, {
              title: "Auth worker",
              pendingOperatorActionCount: childActions.length,
              pendingOperatorActions: childActions.map((a) => ({
                kind: "approval",
                id: a.id,
                summary: a.summary,
                createdAt: a.createdAt,
              })),
              pendingRuntimeRequest: firstChild
                ? { kind: firstChild.kind, id: firstChild.id, createdAt: firstChild.createdAt }
                : null,
            }),
          },
        },
        activeThread: {
          ...current.activeThread,
          projection: makeProjection(THREAD_ID, {
            runtimeRequests: mainRequests,
            turnItems: mainItems,
          }),
        },
        inspectedChild: {
          ...current.inspectedChild,
          activeThread: {
            ...current.inspectedChild.activeThread,
            projection: makeProjection(CHILD_ID, {
              runtimeRequests: childRequests,
              turnItems: childItems,
            }),
          },
        },
      });
    };

    seed({
      threads: [
        makeThreadShell(THREAD_ID, {
          title: "Ops mission",
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            { kind: "approval", id: "req-a", summary: "Run unit tests", createdAt: FIXTURE_T0 },
          ],
          pendingRuntimeRequest: { kind: "command", id: "req-a", createdAt: FIXTURE_T0 },
        }),
        makeThreadShell(CHILD_ID, {
          title: "Auth worker",
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [
            { kind: "approval", id: "req-b", summary: "Edit auth config", createdAt: T1 },
          ],
          pendingRuntimeRequest: { kind: "file-change", id: "req-b", createdAt: T1 },
        }),
      ],
      projection: makeProjection(THREAD_ID, { runtimeRequests: [reqA], turnItems: [itemA] }),
      inspectedProjection: makeProjection(CHILD_ID, {
        runtimeRequests: [reqB],
        turnItems: [itemB],
      }),
    });
    mount();

    type("!ap");
    expect(document.activeElement).toBe(input());
    expect(options().map((row) => row.textContent)).toEqual([
      expect.stringContaining("Run unit tests"),
      expect.stringContaining("Edit auth config"),
    ]);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");

    // 1. External insertion ABOVE the highlighted index keeps highlight anchored to req-a (now index 1).
    act(() => {
      setQueue(
        [
          { id: "req-x", summary: "Deploy prod build", createdAt: T_EARLY, kind: "command" },
          { id: "req-a", summary: "Run unit tests", createdAt: FIXTURE_T0, kind: "command" },
        ],
        [{ id: "req-b", summary: "Edit auth config", createdAt: T1, kind: "file-change" }],
        [reqX, reqA],
        [itemX, itemA],
        [reqB],
        [itemB],
      );
    });
    expect(options()).toHaveLength(3);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[1]?.id);

    // Decision chord still answers the originally reviewed req-a, never the newly inserted req-x.
    press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(1);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: THREAD_ID, requestId: "req-a", decision: "accept" }),
    );

    // Deliberate ArrowUp moves from anchored index 1 (req-a) to index 0 (req-x), arming req-x.
    press("ArrowUp");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    press("D", { ctrlKey: true, shiftKey: true, code: "KeyD" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: THREAD_ID, requestId: "req-x", decision: "decline" }),
    );

    // 2. External removal AT the highlighted index (req-x and req-a resolve, leaving successor req-b).
    act(() => {
      setQueue(
        [],
        [{ id: "req-b", summary: "Edit auth config", createdAt: T1, kind: "file-change" }],
        [],
        [],
        [reqB],
        [itemB],
      );
    });
    expect(options()).toHaveLength(1);
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    expect(input().getAttribute("aria-activedescendant")).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Approval list changed",
    );

    // All decision chords (Latin & Cyrillic) are suppressed until deliberate navigation.
    for (const [key, init] of [
      ["A", { ctrlKey: true, shiftKey: true, code: "KeyA" }],
      ["а", { ctrlKey: true, shiftKey: true, code: "KeyA" }],
      ["D", { ctrlKey: true, shiftKey: true, code: "KeyD" }],
      ["д", { ctrlKey: true, shiftKey: true, code: "KeyD" }],
      ["y", { altKey: true, code: "KeyY" }],
      ["з", { altKey: true, code: "KeyY" }],
      ["d", { altKey: true, code: "KeyD" }],
      ["д", { altKey: true, code: "KeyD" }],
    ] as const) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      act(() => {
        input().dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    }
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);

    // Alt+A (Latin & Cyrillic) still routes to Triage without dispatching any decision.
    press("a", { altKey: true, code: "KeyA" });
    press("а", { altKey: true, code: "KeyA" });
    expect(spies.setActiveLens).toHaveBeenCalledTimes(2);
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("triage");
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(2);

    // Deliberate ArrowDown selects the successor req-b and re-arms decision chords.
    press("ArrowDown");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(3);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "accept" }),
    );

    // 3. In-place payload drift on req-b suppresses keyboard chords until deliberate reselection or typed filter.
    const itemBDrifted = makeApprovalItem(CHILD_ID, "req-b", "Drop auth tables", "file-change");
    act(() => {
      setQueue(
        [],
        [{ id: "req-b", summary: "Drop auth tables", createdAt: T1, kind: "file-change" }],
        [],
        [],
        [reqB],
        [itemBDrifted],
      );
    });
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" });
    press("D", { ctrlKey: true, shiftKey: true, code: "KeyD" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(3);

    // Typed filter entry counts as deliberate selection of the newly filtered payload.
    type("!ap drop");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    press("D", { ctrlKey: true, shiftKey: true, code: "KeyD" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(4);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "decline" }),
    );

    // 4. Pointer live-check: mousedown on one payload followed by click after replacement refuses,
    // and a stale click after synchronous shell removal never dispatches.
    type("!ap");
    const approveBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approve Drop auth tables"]',
    )!;
    expect(approveBtn).not.toBeNull();
    act(() => {
      approveBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    const itemBThird = makeApprovalItem(CHILD_ID, "req-b", "Rewrite prod keys", "file-change");
    act(() => {
      setQueue(
        [],
        [{ id: "req-b", summary: "Rewrite prod keys", createdAt: T1, kind: "file-change" }],
        [],
        [],
        [reqB],
        [itemBThird],
      );
    });
    const nextApproveBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approve Rewrite prod keys"]',
    )!;
    expect(nextApproveBtn).not.toBeNull();
    // Payload drift remounts inline controls and refuses a click paired with the stale mousedown.
    expect(nextApproveBtn).not.toBe(approveBtn);
    act(() => {
      nextApproveBtn.click();
    });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(4);

    // Deliberate pointer hover after external change re-anchors the row so keyboard chords resume.
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    act(() => {
      options()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(5);
    expect(spies.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: CHILD_ID, requestId: "req-b", decision: "accept" }),
    );

    // Stale closure click when shell removed req-b before React re-rendered must fail live check.
    act(() => {
      setQueue([], [], [], [], [reqB], [itemBThird]);
      nextApproveBtn.click();
    });
    await flush();
    expect(spies.dispatchCommand).toHaveBeenCalledTimes(5);

    // 5. External arrival into an empty !ap queue stays unhighlighted and localizes the status notice in Serbian.
    await act(async () => setLanguage("sr-Cyrl"));
    try {
      type("!ap");
      expect(options()).toHaveLength(0);
      act(() => {
        setQueue(
          [],
          [{ id: "req-b", summary: "Rewrite prod keys", createdAt: T1, kind: "file-change" }],
          [],
          [],
          [reqB],
          [itemBThird],
        );
      });
      expect(options()).toHaveLength(1);
      expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        "Листа одобрења се променила. Изаберите захтев пре одлуке.",
      );
      expect(options()[0]?.textContent).toContain("Rewrite prod keys");
      press("а", { ctrlKey: true, shiftKey: true, code: "KeyA" });
      await flush();
      expect(spies.dispatchCommand).toHaveBeenCalledTimes(5);
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it(">roster keeps the palette, prompt, and an inline error when the launch is rejected", async () => {
    const spies = operatorSpies();
    let rejectLaunch: (error: Error) => void = () => undefined;
    spies.launchThread.mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectLaunch = reject;
        }),
    );
    seed({
      settings: {
        defaultRuntimeMode: "auto",
        teamRosters: [
          { id: "review-squad", name: "Review Squad", keywords: ["review"], seats: [{ id: "s1" }] },
        ],
      } as unknown as WireServerSettings,
    });
    mount();

    const prompt = ">roster review: fix the auth flow";
    type(prompt);
    press("Enter");
    await flush();
    expect(spies.launchThread).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Launching Review Squad mission",
    );
    // A second Enter while the launch is in flight does not dispatch again.
    press("Enter");
    await flush();
    expect(spies.launchThread).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectLaunch(new Error("A thread launch is already in progress."));
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
    });
    expect(spies.setCommandPaletteOpen).not.toHaveBeenCalled();
    expect(input().value).toBe(prompt);
    const alert = Array.from(container.querySelectorAll('[role="alert"]')).find((el) =>
      el.textContent?.includes("Review Squad"),
    );
    expect(alert?.textContent).toContain("A thread launch is already in progress.");

    // Retrying with the preserved prompt launches and only then closes the palette.
    press("Enter");
    await flush();
    expect(spies.launchThread).toHaveBeenCalledTimes(2);
    expect(spies.setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it(">stop wave arms an inline confirmation, Escape cancels it first, and only confirming stops", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [seat("a", { title: "Seat A" }), seat("b", { title: "Seat B" })],
      projection: makeProjection(THREAD_ID),
    });
    mount();
    const confirmStrip = () =>
      Array.from(container.querySelectorAll('[role="alert"]')).find((el) =>
        el.textContent?.includes("will be interrupted"),
      );

    type(">stop wave");
    const stop = options().find((row) => row.textContent?.includes("Stop wave"));
    expect(stop).toBeDefined();
    act(() => stop!.click());
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();
    expect(spies.setCommandPaletteOpen).not.toHaveBeenCalled();
    expect(confirmStrip()?.textContent).toContain("2 live seats will be interrupted");
    expect(stop!.textContent).toContain("CONFIRM");

    // Escape drops the confirmation and leaves the palette open.
    press("Escape");
    expect(confirmStrip()).toBeUndefined();
    expect(spies.setCommandPaletteOpen).not.toHaveBeenCalled();
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();

    press("Enter");
    expect(confirmStrip()).toBeDefined();
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();
    press("Enter");
    expect(spies.stopSubagentWave).toHaveBeenCalledWith(
      THREAD_ID,
      expect.arrayContaining(["sub-a", "sub-b"]),
    );
    expect(spies.setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("keeps the exact review prompt in English while the generic wave label is localized", async () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", { title: "Layout", role: "design" }),
        seat("b", { title: "Types", role: "review" }),
      ],
      projection: makeProjection(THREAD_ID),
    });
    mount();
    try {
      for (const lang of ["en", "sr-Cyrl"] as const) {
        await act(async () => setLanguage(lang));
        type(">Draft review Wave 1");
        const review = options().find((row) =>
          row.textContent?.includes(
            lang === "en" ? "Draft review · Wave 1" : "Нацрт прегледа · Талас 1",
          ),
        );
        expect(review).toBeDefined();
        act(() => review!.click());
        const update = spies.updateThreadDraft.mock.lastCall![1] as (draft: { text: string }) => {
          text: string;
        };
        expect(update({ text: "" }).text).toBe(
          'Review wave "Wave 1": compare the 2 seat results, flag disagreements and risks, and propose one synthesis.',
        );
      }
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("localizes operator rows and the stop confirmation in Serbian while prompts and stop payloads stay intact", async () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", { title: "Seat A", phase: "thinking" }),
        seat("b", { title: "Seat B", phase: "thinking" }),
      ],
      projection: makeProjection(THREAD_ID),
    });
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    try {
      mount();
      type("@");
      const seats = container.querySelector('[role="group"][aria-label="Активна места"]');
      expect(seats?.textContent).toContain("Seat A");
      expect(seats?.textContent).toContain("РАЗМИШЉА");
      expect(container.querySelector('svg[aria-label="Seat A: трака активности"]')).not.toBeNull();

      type(">");
      const review = options().find((row) => row.textContent?.includes("Нацрт прегледа"));
      act(() => review!.click());
      const updater = spies.updateThreadDraft.mock.lastCall?.[1] as (draft: {
        readonly text: string;
      }) => { readonly text: string };
      expect(updater({ text: "" }).text).toMatch(/^Review wave ".+": compare the 2 seat results/u);

      // English keywords keep matching after translation.
      type(">stop wave");
      const stop = options().find((row) => row.textContent?.includes("Заустави талас"));
      act(() => stop!.click());
      const strip = Array.from(container.querySelectorAll('[role="alert"]')).find((el) =>
        el.textContent?.includes("Enter потврђује"),
      );
      expect(strip?.textContent).toMatch(
        /Зауставити .+\? Биће прекинута 2 активна места\. Enter потврђује, Esc отказује\./u,
      );
      expect(strip?.textContent).toContain("Откажи");
      expect(strip?.textContent).toContain("Заустави 2 места");
      expect(stop!.textContent).toContain("ПОТВРДИ");
      press("Enter");
      expect(spies.stopSubagentWave).toHaveBeenCalledWith(
        THREAD_ID,
        expect.arrayContaining(["sub-a", "sub-b"]),
      );
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("never stops a live wave on > then Enter, and re-arms when the affected seat count drifts", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [seat("a", { title: "Seat A" }), seat("b", { title: "Seat B" })],
      projection: makeProjection(THREAD_ID),
    });
    mount();

    type(">");
    const kinds = options().map((row) => row.textContent ?? "");
    const firstStop = kinds.findIndex((text) => text.includes("Stop wave"));
    expect(firstStop).toBeGreaterThan(0);
    expect(kinds[0]).toContain("Draft review");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();
    expect(spies.updateThreadDraft).toHaveBeenCalledWith(THREAD_ID, expect.any(Function));
    const updater = spies.updateThreadDraft.mock.lastCall?.[1] as (draft: {
      readonly text: string;
    }) => { readonly text: string };
    expect(updater({ text: "" }).text).toMatch(/^Review wave /u);

    type(">stop");
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();

    // Seat B finishes while armed: the binding (thread, wave, 2 seats) no longer holds.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          a: seat("a", { title: "Seat A" }),
          b: seat("b", { title: "Seat B", phase: "completed", completedAtMs: NOW_MS - 1_000 }),
        },
      });
    });
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();
    expect(container.textContent).toContain("1 live seat will be interrupted");
    press("Enter");
    expect(spies.stopSubagentWave).toHaveBeenCalledTimes(1);
    expect(spies.stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["sub-a"]);

    type("#wave");
    expect(options()).toHaveLength(1);
    press("Enter");
    expect(spies.setSelectedWaveIdForThread).toHaveBeenCalledWith(THREAD_ID, "run-1:wave-0");
  });

  it("types j and k into the search input instead of navigating, and ignores keys mid-composition", () => {
    operatorSpies();
    seed();
    mount();

    const first = input().getAttribute("aria-activedescendant");
    for (const key of ["j", "k"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => {
        input().dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(input().getAttribute("aria-activedescendant")).toBe(first);
    }
    type("j");
    expect(input().value).toBe("j");
    type("");
    type("k");
    expect(input().value).toBe("k");
    type("");

    // An IME composition owns arrows, Enter, and Escape until it commits.
    press("ArrowDown", { isComposing: true });
    expect(input().getAttribute("aria-activedescendant")).toBe(first);
    const setOpen = vi.fn();
    act(() => useCockpitStore.setState({ setCommandPaletteOpen: setOpen }));
    press("Escape", { isComposing: true });
    expect(setOpen).not.toHaveBeenCalled();
    press("ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).not.toBe(first);

    expect(container.textContent).toContain("GHOST//CMD");
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Filter by @seat"]')!.click();
    });
    expect(input().value).toBe("@");
    expect(container.querySelector('[role="dialog"]')?.getAttribute("data-palette-mode")).toBe(
      "seats",
    );
  });

  it("disarms wave-stop confirmation on equal-count seat replacement, growth, and removal+return, while staying armed on order permutation", () => {
    const spies = operatorSpies();
    seed({
      telemetry: [
        seat("a", { subagentId: "sub-a", title: "Seat A" }),
        seat("b", { subagentId: "sub-b", title: "Seat B" }),
      ],
    });
    mount();

    type(">stop wave");
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();

    // Equal-count replacement {sub-a, sub-b} -> {sub-a, sub-c} disarms confirmation.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          a: seat("a", { subagentId: "sub-a", title: "Seat A" }),
          c: seat("c", { subagentId: "sub-c", title: "Seat C" }),
        },
      });
    });
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();

    // Order permutation {sub-c, sub-a} stays armed.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          c: seat("c", { subagentId: "sub-c", title: "Seat C" }),
          a: seat("a", { subagentId: "sub-a", title: "Seat A" }),
        },
      });
    });
    // Removal + return must NOT stay armed.
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          a: seat("a", { subagentId: "sub-a", phase: "completed", completedAtMs: NOW_MS }),
          c: seat("c", { subagentId: "sub-c", phase: "completed", completedAtMs: NOW_MS }),
        },
      });
    });
    act(() => {
      useCockpitStore.setState({
        subagentTelemetryByKey: {
          a: seat("a", { subagentId: "sub-a", title: "Seat A" }),
          c: seat("c", { subagentId: "sub-c", title: "Seat C" }),
        },
      });
    });
    press("Enter");
    expect(spies.stopSubagentWave).not.toHaveBeenCalled();
    press("Enter");
    expect(spies.stopSubagentWave).toHaveBeenCalledTimes(1);
    expect(spies.stopSubagentWave).toHaveBeenCalledWith(THREAD_ID, ["sub-a", "sub-c"]);
  });

  it("honors hobotnica.json fileDefaultThreadEnvMode in roster launches and does not let a stale launch close a reopened palette", async () => {
    let resolveLaunch: (() => void) | null = null;
    const launchThread = vi.fn(
      () =>
        new Promise<never>((resolve) => {
          resolveLaunch = () => resolve({} as never);
        }),
    );
    const listVcsRefs = vi.fn().mockResolvedValue({
      refs: [
        {
          name: "origin/main",
          isDefault: true,
          isRemote: true,
          current: false,
          worktreePath: null,
        },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
    });
    const setCommandPaletteOpen = vi.fn();
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-wt": {
            ...fixtureMakeProject({ id: "proj-wt", title: "Worktree Project" }),
            fileDefaultThreadEnvMode: "worktree",
          },
        },
        threadsById: {
          [THREAD_ID]: makeThreadShell(THREAD_ID, { projectId: "proj-wt", title: "Root" }),
        },
      },
      activeThreadId: THREAD_ID,
      commandPaletteOpen: true,
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: FIXTURE_T0,
          models: [
            {
              slug: "gpt-5.4",
              name: "GPT 5.4",
              shortName: "GPT 5.4",
              isDefault: true,
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
      settings: {
        defaultRuntimeMode: "auto",
        defaultThreadEnvMode: null,
        newWorktreesStartFromOrigin: true,
        projectSettingsOverrides: {},
        teamRosters: [
          {
            id: "roster-alpha",
            name: "Alpha",
            keywords: ["alpha"],
            seats: [],
          } as never,
        ],
      } as never,
      launchThread,
      listVcsRefs,
      setCommandPaletteOpen,
      searchThreads: vi.fn().mockResolvedValue({ matches: [] }),
    });

    mount();
    type(">roster alpha: ship it");
    await act(async () => {
      press("Enter");
      await Promise.resolve();
    });
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-wt",
        workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      }),
      expect.anything(),
    );

    // Close and reopen a fresh palette before the first launch resolves.
    act(() => root.render(<></>));
    setCommandPaletteOpen.mockClear();
    mount();
    type("fresh query");

    await act(async () => {
      resolveLaunch!();
      await Promise.resolve();
    });
    expect(setCommandPaletteOpen).not.toHaveBeenCalled();
    expect(input().value).toBe("fresh query");
  });

  it("excludes archived remote search results and surfaces rejected settle/fork errors via lastError", async () => {
    vi.useFakeTimers();
    try {
      const dispatchCommand = vi.fn().mockRejectedValue(new Error("Server unavailable"));
      const archivedThread = makeThreadShell("thread-arch", { title: "Archived Alpha" });
      const searchThreads = vi.fn().mockResolvedValue({
        matches: [
          {
            threadId: "thread-arch",
            projectId: "proj-1",
            snippet: "archived snippet",
            updatedAt: T1,
          },
        ],
        threads: [archivedThread],
      });
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: { "proj-1": fixtureMakeProject() },
          threadsById: {
            [THREAD_ID]: makeThreadShell(THREAD_ID, { title: "Live Thread", updatedAt: T1 }),
          },
          archivedThreadsById: { "thread-arch": archivedThread },
        },
        activeThreadId: THREAD_ID,
        commandPaletteOpen: true,
        lastError: null,
        dispatchCommand,
        searchThreads,
        setCommandPaletteOpen: vi.fn(),
      });
      mount();

      type("Archived Alpha");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(options().some((opt) => opt.textContent?.includes("Archived Alpha"))).toBe(false);

      type("Settle thread");
      await act(async () => {
        press("Enter");
        await Promise.resolve();
      });
      expect(useCockpitStore.getState().lastError).toBe(
        "Could not settle thread. Server unavailable",
      );

      useCockpitStore.setState({ lastError: null });
      type("Fork thread");
      await act(async () => {
        press("Enter");
        await Promise.resolve();
      });
      expect(useCockpitStore.getState().lastError).toBe(
        "Could not fork thread. Server unavailable",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CommandPalette workspace actions", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  function makeWorkspaceActions(focusMode = false) {
    return {
      focusMode,
      toggleFocus: vi.fn(),
      setPaneCount: vi.fn(),
      cyclePane: vi.fn(),
      openBeside: vi.fn(),
    };
  }

  function renderWorkspacePalette(
    options: {
      readonly activeThreadId?: string | null;
      readonly workspaceActions?: ReturnType<typeof makeWorkspaceActions> | undefined;
    } = {},
  ) {
    const activeThreadId =
      options.activeThreadId === undefined ? "thread-alpha" : options.activeThreadId;
    const mocks = {
      selectThread: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      searchThreads: vi.fn().mockResolvedValue({ matches: [] }),
    };
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": fixtureMakeProject() },
        threadsById: {
          "thread-alpha": makeThreadShell("thread-alpha", { title: "Alpha parser", updatedAt: T1 }),
          "thread-beta": makeThreadShell("thread-beta", {
            title: "Beta renderer",
            updatedAt: FIXTURE_T0,
          }),
        },
      },
      activeThreadId,
      activeThread: { ...createInitialActiveThreadState(), threadId: activeThreadId },
      commandPaletteOpen: true,
      ...mocks,
    });
    act(() => {
      root.render(
        <CommandPalette onStartDraft={vi.fn()} workspaceActions={options.workspaceActions} />,
      );
    });
    return mocks;
  }

  const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const besideButtons = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter((button) =>
      button.getAttribute("aria-label")?.endsWith(" beside"),
    );
  const pressEnter = (init: KeyboardEventInit = {}) =>
    act(() => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
    });
  const typeQuery = (value: string) =>
    act(() => {
      setNativeValue(input(), value);
    });

  it("lists Focus, pane count, and pane cycling in a Workspace group and closes before each runs", () => {
    const workspace = makeWorkspaceActions();
    const mocks = renderWorkspacePalette({ workspaceActions: workspace });

    const group = container.querySelector('[role="group"][aria-label="Workspace"]');
    const labels = Array.from(group?.querySelectorAll('[role="option"]') ?? []).map(
      (option) => option.textContent,
    );
    expect(labels).toEqual([
      "Focus current chatCtrl+Shift+F",
      "Show two panes",
      "Show three panes",
      "Next pane",
      "Previous pane",
    ]);

    act(() => findOption(container, "Focus current chat")!.click());
    expect(workspace.toggleFocus).toHaveBeenCalledTimes(1);
    expect(mocks.setCommandPaletteOpen).toHaveBeenLastCalledWith(false);
    expect(mocks.setCommandPaletteOpen.mock.invocationCallOrder[0]).toBeLessThan(
      workspace.toggleFocus.mock.invocationCallOrder[0]!,
    );

    act(() => findOption(container, "Show two panes")!.click());
    act(() => findOption(container, "Show three panes")!.click());
    expect(workspace.setPaneCount.mock.calls).toEqual([[2], [3]]);

    act(() => findOption(container, "Next pane")!.click());
    act(() => findOption(container, "Previous pane")!.click());
    expect(workspace.cyclePane.mock.calls).toEqual([[1], [-1]]);
    expect(mocks.selectThread).not.toHaveBeenCalled();
  });

  it("offers Exit Focus while focused, finds it by search, and runs it on Enter", () => {
    vi.useFakeTimers();
    try {
      const workspace = makeWorkspaceActions(true);
      renderWorkspacePalette({ workspaceActions: workspace });
      expect(findOption(container, "Focus current chat")).toBeUndefined();

      typeQuery("exit focus");
      expect(input().value).toBe("exit focus");
      expect(input().getAttribute("aria-activedescendant")).toBe(
        findOption(container, "Exit Focus")?.id,
      );
      pressEnter();
      expect(workspace.toggleFocus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables Focus current chat without an active thread", () => {
    const workspace = makeWorkspaceActions();
    renderWorkspacePalette({ activeThreadId: null, workspaceActions: workspace });
    const focus = findOption(container, "Focus current chat")!;
    expect(focus.disabled).toBe(true);
    expect(focus.textContent).toContain("No thread");
    act(() => focus.click());
    expect(workspace.toggleFocus).not.toHaveBeenCalled();
  });

  it("opens another thread beside the current one by pointer without selecting it", () => {
    const workspace = makeWorkspaceActions();
    const mocks = renderWorkspacePalette({ workspaceActions: workspace });

    const buttons = besideButtons();
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Open Beta renderer beside",
    ]);
    expect(buttons[0]!.closest('[role="option"]')).toBeNull();
    expect(findOption(container, "Beta renderer")?.getAttribute("aria-keyshortcuts")).toBe(
      "Shift+Enter",
    );
    expect(findOption(container, "Alpha parser")?.hasAttribute("aria-keyshortcuts")).toBe(false);

    act(() => buttons[0]!.click());
    expect(workspace.openBeside).toHaveBeenCalledWith("thread-beta");
    expect(mocks.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    expect(mocks.selectThread).not.toHaveBeenCalled();
  });

  it("opens the highlighted search result beside with Shift+Enter while plain Enter still selects", () => {
    vi.useFakeTimers();
    try {
      const workspace = makeWorkspaceActions();
      const mocks = renderWorkspacePalette({ workspaceActions: workspace });

      typeQuery("beta");
      const beta = findOption(container, "Beta renderer")!;
      act(() => {
        beta.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expect(input().getAttribute("aria-activedescendant")).toBe(beta.id);
      expect(container.textContent).toContain("Open beside");

      pressEnter({ shiftKey: true });
      expect(workspace.openBeside).toHaveBeenCalledWith("thread-beta");
      expect(mocks.selectThread).not.toHaveBeenCalled();
      expect(input().value).toBe("beta");

      pressEnter();
      expect(mocks.selectThread).toHaveBeenCalledWith("thread-beta");
      expect(workspace.openBeside).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the legacy palette when no workspace actions are provided", () => {
    vi.useFakeTimers();
    try {
      const mocks = renderWorkspacePalette();
      expect(container.querySelector('[role="group"][aria-label="Workspace"]')).toBeNull();
      expect(besideButtons()).toEqual([]);

      typeQuery("beta");
      act(() => {
        findOption(container, "Beta renderer")!.dispatchEvent(
          new MouseEvent("mouseover", { bubbles: true }),
        );
      });
      pressEnter({ shiftKey: true });
      expect(mocks.selectThread).toHaveBeenCalledWith("thread-beta");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CommandPalette Chief of Staff roles", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  const worker = makeThreadShell("worker", { title: "Parser work", projectId: "proj-1" });
  const globalChief = makeThreadShell("chief-g", {
    title: "Fleet command",
    projectId: "proj-2",
    chiefOfStaffScope: "global",
  });
  const projectChief = makeThreadShell("chief-p", {
    title: "Repo lead",
    projectId: "proj-1",
    chiefOfStaffScope: "project",
  });

  function setThreads(threads: ReadonlyArray<WireOrchestrationV2ThreadShell>) {
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
    }));
  }

  function renderPalette(
    threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
    options: {
      readonly activeThreadId?: string | null;
      readonly selectedProjectFilterId?: string | null;
      readonly openBeside?: (threadId: string) => void;
    } = {},
  ) {
    const activeThreadId = options.activeThreadId === undefined ? "worker" : options.activeThreadId;
    const mocks = {
      selectThread: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setThreadChiefOfStaff: vi.fn().mockResolvedValue(undefined),
      searchThreads: vi.fn().mockResolvedValue({ matches: [], threads: [] }),
    };
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-1": makeProject({ id: "proj-1", title: "Atlas" }),
          "proj-2": makeProject({ id: "proj-2", title: "Borealis" }),
        },
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThreadId,
      activeThread: { ...createInitialActiveThreadState(), threadId: activeThreadId },
      selectedProjectFilterId: options.selectedProjectFilterId ?? null,
      commandPaletteOpen: true,
      ...mocks,
    });
    const { openBeside } = options;
    act(() => {
      root.render(
        <CommandPalette
          onStartDraft={vi.fn()}
          workspaceActions={
            openBeside && {
              focusMode: false,
              toggleFocus: vi.fn(),
              setPaneCount: vi.fn(),
              cyclePane: vi.fn(),
              openBeside,
            }
          }
        />,
      );
    });
    return mocks;
  }

  const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const dispatchKey = (key: string, init: KeyboardEventInit = {}) =>
    input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  const press = (key: string, init: KeyboardEventInit = {}) =>
    act(() => void dispatchKey(key, init));
  const search = (value: string) => act(() => setNativeValue(input(), value));
  const banner = () => container.querySelector<HTMLElement>('[role="alert"]');
  const highlighted = () => container.querySelector('[role="option"][aria-selected="true"]');

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("jumps to the Global Chief of Staff, or opens it beside with Shift+Enter", () => {
    const openBeside = vi.fn();
    const mocks = renderPalette([worker, globalChief, projectChief], { openBeside });

    search("jump to global");
    const jump = findOption(container, "Jump to Global Chief of Staff")!;
    expect(jump.textContent).toContain("Fleet command · Borealis");
    expect(jump.getAttribute("aria-keyshortcuts")).toBe("Shift+Enter");
    expect(highlighted()).toBe(jump);

    press("Enter", { shiftKey: true });
    expect(openBeside).toHaveBeenCalledWith("chief-g");
    expect(mocks.selectThread).not.toHaveBeenCalled();

    press("Enter");
    expect(mocks.selectThread).toHaveBeenCalledWith("chief-g");
    expect(mocks.setCommandPaletteOpen).toHaveBeenLastCalledWith(false);
  });

  it("targets the active thread's project first and the selected project filter second", () => {
    const otherChief = makeThreadShell("chief-2", {
      title: "Borealis lead",
      projectId: "proj-2",
      chiefOfStaffScope: "project",
    });
    renderPalette([worker, projectChief, otherChief], { selectedProjectFilterId: "proj-2" });
    const jump = () => findOption(container, "Jump to Project Chief of Staff")!;
    expect(jump().textContent).toContain("Repo lead · Atlas");

    act(() => setThreads([worker, otherChief]));
    expect(jump().textContent).toContain("Borealis lead · Borealis");
  });

  it("disables each jump with a reason when nothing holds the role", () => {
    const mocks = renderPalette([worker], { activeThreadId: null });
    const globalJump = findOption(container, "Jump to Global Chief of Staff")!;
    const projectJump = findOption(container, "Jump to Project Chief of Staff")!;
    expect(globalJump.disabled).toBe(true);
    expect(globalJump.textContent).toContain("No Global Chief of Staff");
    expect(projectJump.disabled).toBe(true);
    expect(projectJump.textContent).toContain("No active project");
    act(() => globalJump.click());
    expect(mocks.selectThread).not.toHaveBeenCalled();
  });

  it("stamps Chiefs of Staff in thread results and finds them by role", () => {
    renderPalette([worker, globalChief, projectChief]);
    search("cos");
    const threads = container.querySelector<HTMLElement>('[role="group"][aria-label="Threads"]')!;
    const stamp = (title: string) =>
      findOption(threads, title)?.querySelector(".ghost-cmd-stamp")?.textContent;
    expect(stamp("Fleet command")).toBe("Global CoS");
    expect(stamp("Repo lead")).toBe("CoS");
    expect(findOption(threads, "Parser work")).toBeUndefined();
  });

  it("sets and removes a free role on the active thread without asking", () => {
    const mocks = renderPalette([worker]);
    const group = () =>
      container.querySelector('[role="group"][aria-label="This Thread"]')?.textContent ?? "";
    expect(group()).toContain("Set as Project Chief of Staff");
    expect(group()).toContain("Set as Global Chief of Staff");
    expect(group()).not.toContain("Remove Chief of Staff");

    act(() => findOption(container, "Set as Project Chief of Staff")!.click());
    expect(banner()).toBeNull();
    expect(mocks.setThreadChiefOfStaff).toHaveBeenLastCalledWith("worker", "project");
    expect(mocks.setCommandPaletteOpen).toHaveBeenLastCalledWith(false);

    act(() => setThreads([{ ...worker, chiefOfStaffScope: "project" }]));
    expect(group()).not.toContain("Set as Project Chief of Staff");
    act(() => findOption(container, "Remove Chief of Staff")!.click());
    expect(mocks.setThreadChiefOfStaff).toHaveBeenLastCalledWith("worker", null);
  });

  it("names the replaced holder, disarms on Escape, and replaces only on the second press", () => {
    const mocks = renderPalette([worker, globalChief]);
    search("set as global");
    expect(highlighted()?.textContent).toContain("Replaces Fleet command");

    press("Enter");
    expect(banner()?.textContent).toContain(
      "Replace Fleet command as Global Chief of Staff? Enter confirms, Esc cancels.",
    );
    expect(highlighted()?.textContent).toContain("CONFIRM");
    expect(mocks.setThreadChiefOfStaff).not.toHaveBeenCalled();

    press("Escape");
    expect(banner()).toBeNull();
    expect(mocks.setCommandPaletteOpen).not.toHaveBeenCalled();

    press("Enter");
    act(() =>
      Array.from(banner()!.querySelectorAll("button"))
        .find((button) => button.textContent === "Replace holder")!
        .click(),
    );
    expect(mocks.setThreadChiefOfStaff).toHaveBeenCalledExactlyOnceWith("worker", "global");
    expect(mocks.setCommandPaletteOpen).toHaveBeenCalledWith(false);
  });

  it("asks again when another thread took the role before the confirming press", () => {
    const mocks = renderPalette([worker, globalChief]);
    const successor = makeThreadShell("chief-g2", {
      title: "New command",
      projectId: "proj-2",
      chiefOfStaffScope: "global",
    });
    search("set as global");
    press("Enter");
    act(() => {
      // The press lands before React renders the new holder.
      setThreads([worker, successor]);
      dispatchKey("Enter");
    });
    expect(mocks.setThreadChiefOfStaff).not.toHaveBeenCalled();
    expect(banner()?.textContent).toContain("Replace New command as Global Chief of Staff?");

    press("Enter");
    expect(mocks.setThreadChiefOfStaff).toHaveBeenCalledExactlyOnceWith("worker", "global");
  });

  it("disarms when a rendered change replaces or removes the named holder", () => {
    const mocks = renderPalette([worker, globalChief]);
    search("set as global");
    press("Enter");
    expect(banner()).not.toBeNull();
    act(() => setThreads([worker]));
    expect(banner()).toBeNull();

    act(() => setThreads([worker, globalChief]));
    expect(banner()).toBeNull();
    expect(mocks.setThreadChiefOfStaff).not.toHaveBeenCalled();
  });
});

describe("CommandPalette Serbian Cyrillic interface", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      await setLanguage("en");
    });
  });

  it("switches built-in copy while mounted, matches translated titles and English keywords, and keeps user data", async () => {
    vi.useFakeTimers();
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject() },
        threadsById: { "thread-1": makeThreadShell("thread-1", { title: "Fix login flow" }) },
      },
      activeThreadId: "thread-1",
      commandPaletteOpen: true,
      dispatchCommand,
      setCommandPaletteOpen: vi.fn(),
      searchThreads: vi.fn().mockResolvedValue({ matches: [], threads: [] }),
    });
    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });
    const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const group = (label: string) =>
      container.querySelector(`[role="group"][aria-label="${label}"]`)?.textContent ?? "";
    expect(input().placeholder).toBe("Search fleet, threads, or spawn wave...");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(input().placeholder).toBe("Претражите флоту, нити или покрените талас...");
    expect(input().getAttribute("aria-label")).toBe("Претрага команди и нити");
    expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
      "Палета команди",
    );
    expect(group("Брзе радње")).toContain("Нова нит");
    expect(group("Ова нит")).toContain("Заврши нит");
    expect(group("Недавне нити")).toContain("Fix login flow");
    expect(group("Недавне нити")).toContain("тренутна");
    expect(group("Недавне нити")).toContain("Hobotnica");
    expect(container.textContent).toContain("СПРЕМНО");
    expect(container.textContent).toContain("Кретање");
    expect(container.querySelector('[aria-label="Филтрирај по @seat"]')).not.toBeNull();

    for (const query of ["подешавања", "preferences", "Open Settings"]) {
      act(() => setNativeValue(input(), query));
      expect(findOption(container, "Отвори подешавања")?.textContent).toContain("Ctrl+S");
    }
    act(() => setNativeValue(input(), "заврши"));
    act(() => findOption(container, "Заврши нит")!.click());
    expect(dispatchCommand).toHaveBeenLastCalledWith({
      type: "thread.settle",
      commandId: expect.any(String),
      threadId: "thread-1",
    });

    act(() => setNativeValue(input(), "zzz-no-match"));
    expect(container.textContent).toContain("Нема одговарајућих команди ни нити.");

    act(() => setNativeValue(input(), ""));
    await act(async () => {
      await setLanguage("en");
    });
    expect(input().placeholder).toBe("Search fleet, threads, or spawn wave...");
    expect(group("Quick Actions")).toContain("New thread");
    expect(container.textContent).not.toContain("Нова нит");
  });

  it("renders intent breadcrumbs and contextual preview metadata without shifting keyboard selection", () => {
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-1": makeProject({ title: "Nightrunner", workspaceRoot: "/work/nr" }),
        },
        threadsById: {
          "thread-1": makeThreadShell("thread-1", {
            title: "Ship Phase 5",
            branch: "feat/nightrunner",
          }),
        },
      },
      activeThreadId: "thread-1",
      commandPaletteOpen: true,
      setCommandPaletteOpen: vi.fn(),
      searchThreads: vi.fn().mockResolvedValue({ matches: [], threads: [] }),
    });
    act(() => {
      root.render(<CommandPalette onStartDraft={vi.fn()} />);
    });

    const input = () => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const breadcrumb = () =>
      container.querySelector<HTMLElement>('[data-palette-breadcrumb="true"]')!;
    const preview = () => container.querySelector<HTMLElement>('[data-palette-preview="true"]')!;

    expect(breadcrumb().textContent).toContain("COMMAND");
    expect(breadcrumb().textContent).toContain("ALL");
    expect(preview().getAttribute("data-preview-kind")).toBe("action");

    // Typing a lens query highlights a lens action and shows target lens + shortcut in preview.
    act(() => setNativeValue(input(), "constellation"));
    expect(breadcrumb().getAttribute("data-active-scope")).toBe("lenses");
    expect(breadcrumb().textContent).toContain("LENSES");
    expect(preview().textContent).toContain("LENS");
    expect(preview().textContent).toContain("Switch active lens");
    expect(preview().querySelector("kbd")).not.toBeNull();

    // Typing a thread title highlights the thread and previews project + branch.
    act(() => setNativeValue(input(), "Ship Phase 5"));
    expect(breadcrumb().getAttribute("data-active-scope")).toBe("threads");
    expect(preview().getAttribute("data-preview-kind")).toBe("thread");
    expect(preview().textContent).toContain("Nightrunner");
    expect(preview().textContent).toContain("feat/nightrunner");

    // Prefix mode updates the breadcrumb mode and clicking the root crumb resets back to ALL.
    act(() => setNativeValue(input(), "@"));
    expect(breadcrumb().textContent).toContain("SEATS");
    const resetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset filter to all"]',
    );
    expect(resetBtn).not.toBeNull();
    act(() => resetBtn!.click());
    expect(input().value).toBe("");
    expect(breadcrumb().textContent).toContain("ALL");
  });
});

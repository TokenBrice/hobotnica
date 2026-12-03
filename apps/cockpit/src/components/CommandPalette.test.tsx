import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import {
  T0 as FIXTURE_T0,
  T1,
  makeProject as fixtureMakeProject,
  makeTelemetryEntry,
  makeThreadShell as fixtureMakeThreadShell,
  setNativeValue,
  setWindowWidth,
  useCockpitTestRoot,
  makeAutoProjection,
  makeAutoShell,
  makeProjection,
} from "../testUtils/cockpitFixtures.ts";
import { StreamHeader } from "./StreamHeader.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function makeProject(): WireOrchestrationProjectShell {
  return {
    id: "proj-1",
    title: "Hobotnica",
    workspaceRoot: "/workspace/hobotnica",
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeThreadShell(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return fixtureMakeThreadShell(id, { ...overrides });
}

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
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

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

    search("attention inbox");
    act(() => findOption(container, "Open Attention Inbox")!.click());
    expect(useCockpitStore.getState().attentionInboxOpen).toBe(true);

    search("return to interrupted work");
    expect(findOption(container, "Return to Interrupted Work")?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    act(() => useCockpitStore.getState().jumpToAttention(thread.id));
    const returnAction = findOption(container, "Return to Interrupted Work")!;
    expect(returnAction.getAttribute("aria-disabled")).not.toBe("true");
    act(() => returnAction.click());
    expect(useCockpitStore.getState().attentionReturnPoint).toBeNull();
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
    const searchThreads = vi.fn().mockResolvedValue({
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
        fixtureMakeThreadShell("thread-settled-99", {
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
        "thread-active-1": fixtureMakeThreadShell("thread-active-1", {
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
        fixtureMakeThreadShell("thread-stale-remote", {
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
        "thread-1": fixtureMakeThreadShell("thread-1", { projectId: "proj-scoped" }),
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
      'button[aria-label="Toggle Fleet Rail (Alt+3)"]',
    )!;
    expect(headerFleetBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      headerFleetBtn.click();
    });
    expect(setFleetRailOpen).toHaveBeenCalledWith(threadId, true);
  });
});

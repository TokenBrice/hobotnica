import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CommandPalette } from "./CommandPalette.tsx";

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
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: "proj-1",
    title: `Thread ${id}`,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/cockpit",
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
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

function makeProjectionWithPlan(threadId: string): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "proj-1",
      title: `Thread ${threadId}`,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feat/cockpit",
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
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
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
    turnItems: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
  };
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
      readonly extraThreads?: ReadonlyArray<WireOrchestrationV2ThreadShell>;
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
        threadsById: Object.fromEntries(
          [...(thread ? [thread] : []), ...(options.extraThreads ?? [])].map((entry) => [
            entry.id,
            entry,
          ]),
        ),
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

  it("offers Settle, Pin, Fork, Open in editor, and Switch model for an active thread via direct store calls", async () => {
    const mocks = renderPalette(makeThreadShell("thread-1"), {
      extraThreads: [makeThreadShell("thread-top", { pinnedAt: T0, pinOrderKey: "g" })],
    });

    const threadGroup = container.querySelector('[role="group"][aria-label="This Thread"]');
    expect(threadGroup?.textContent).toContain("Settle thread");
    expect(threadGroup?.textContent).toContain("Pin thread");
    expect(threadGroup?.textContent).toContain("Fork thread");
    expect(threadGroup?.textContent).toContain("Open in editor");
    expect(threadGroup?.textContent).toContain("Switch model");

    act(() => {
      findOption(container, "Settle thread")!.click();
    });
    expect(mocks.dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "thread.settle", threadId: "thread-1" }),
    );

    act(() => {
      findOption(container, "Pin thread")!.click();
    });
    const pinCommand = mocks.dispatchCommand.mock.lastCall?.[0] as {
      readonly type: string;
      readonly threadId: string;
      readonly orderKey?: string;
    };
    expect(pinCommand).toMatchObject({ type: "thread.pin", threadId: "thread-1" });
    expect(pinCommand.orderKey).toBeDefined();
    expect(pinCommand.orderKey! < "g").toBe(true);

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

  it("uses Move thread to active for settled threads, hides Pin, and keeps Unpin for pinned threads", () => {
    const settledMocks = renderPalette(makeThreadShell("thread-settled", { settledAt: T0 }));
    expect(findOption(container, "Settle thread")).toBeUndefined();
    expect(findOption(container, "Pin thread")).toBeUndefined();
    expect(findOption(container, "Unpin thread")).toBeUndefined();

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

    act(() => {
      root.render(null);
    });
    const pinnedMocks = renderPalette(makeThreadShell("thread-pinned", { pinnedAt: T0 }));
    act(() => {
      findOption(container, "Unpin thread")!.click();
    });
    expect(pinnedMocks.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.unpin", threadId: "thread-pinned" }),
    );

    act(() => {
      root.render(null);
    });
    const settledPinnedMocks = renderPalette(
      makeThreadShell("thread-settled-pinned", { settledAt: T0, pinnedAt: T0 }),
    );
    expect(findOption(container, "Move thread to active")).toBeDefined();
    act(() => {
      findOption(container, "Unpin thread")!.click();
    });
    expect(settledPinnedMocks.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "thread.unpin", threadId: "thread-settled-pinned" }),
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

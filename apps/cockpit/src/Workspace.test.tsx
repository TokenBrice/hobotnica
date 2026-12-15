import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, it, expect, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { useCockpitStore as store } from "./state/cockpitStore.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  makeActiveRun,
  makeClaudeProvider,
  makeProject,
  makeTelemetryEntry,
  makeThreadShell,
  makeProjection,
  setNativeValue,
  setWindowWidth,
  useCockpitTestRoot,
} from "./testUtils/cockpitFixtures.ts";

describe("independent conversation workspace", () => {
  let root: Root;
  let container: HTMLElement;
  useCockpitTestRoot((view) => ({ root, container } = view), {
    windowWidth: 2006,
    hidePortraits: true,
    restoreWindowWidth: true,
  });
  function seed() {
    const ids = ["alpha", "beta", "gamma", "delta"];
    const projectsById = Object.fromEntries(
      ids.map((id) => [id, makeProject({ id, title: id, workspaceRoot: "/repo/" + id })]),
    );
    const threadsById = Object.fromEntries(
      ids.map((id) => [
        id,
        makeThreadShell(id, { projectId: id, title: "Review", branch: "fix/" + id }),
      ]),
    );
    const session = (threadId: string) => ({
      ...createInitialActiveThreadState(),
      threadId,
      synchronized: true,
      projection: makeProjection(threadId, {}, threadsById[threadId]),
    });
    const dispatchCommand = vi.fn().mockResolvedValue({});
    store.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      dispatchCommand,
      shell: { ...createInitialShellState(), synchronized: true, projectsById, threadsById },
      providers: [makeClaudeProvider()],
      activeThreadId: "alpha",
      activeThread: session("alpha"),
      workspace: {
        order: ids.slice(0, 3),
        recent: ids.slice(0, 3),
        count: 3,
        focus: false,
        replacement: null,
      },
      rootThreadsById: { beta: session("beta"), gamma: session("gamma") },
    });
    return dispatchCommand;
  }
  async function mount() {
    await import("./components/ChatPane.tsx");
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }
  const input = (id: string) =>
    container.querySelector<HTMLTextAreaElement>(
      `[data-chat-pane="${id}"] [data-composer-card] textarea`,
    )!;
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const count = () =>
    container.querySelector("[data-thread-panes]")?.getAttribute("data-thread-panes");

  it("preserves independent drafts, send targets and active chat through Focus and resize", async () => {
    const dispatch = seed();
    await mount();
    expect(count()).toBe("3");
    for (const id of ["alpha", "beta", "gamma"]) {
      const pane = container.querySelector(`[data-chat-pane="${id}"]`)!;
      expect(pane.querySelector(".night-identity [data-thread-checkout]")).toBeNull();
      expect(pane.querySelector(".night-recipient")?.textContent).toContain("fix/" + id);
      expect(pane.querySelector(".hud-hdr-title")?.textContent).toContain("Review");
      act(() => input(id).focus());
      act(() => setNativeValue(input(id), "message to " + id));
      expect(store.getState().activeThreadId).toBe(id);
    }
    expect(input("alpha").value).toBe("message to alpha");
    act(() => input("beta").focus());
    act(() => button("Focus current chat").click());
    expect(count()).toBe("1");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(container.querySelector("[data-chat-focus]")).not.toBeNull();
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(count()).toBe("3");
    act(() => setWindowWidth(1003));
    expect(count()).toBe("2");
    act(() => setWindowWidth(970));
    expect(count()).toBe("1");
    act(() => button("Show pane 1, alpha / Review").click());
    expect(store.getState().activeThreadId).toBe("alpha");
    act(() => setWindowWidth(2006));
    expect(input("gamma").value).toBe("message to gamma");
    act(() => input("beta").focus());
    await act(async () => {
      input("beta").dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "beta",
        text: "message to beta",
      }),
    );
    expect(input("alpha").value).toBe("message to alpha");
    expect(input("gamma").value).toBe("message to gamma");
    expect(input("beta").value).toBe("");
  });
  it("chooses both additional projects after one Three command and ignores duplicate picks", async () => {
    seed();
    store.getState().closePane("gamma");
    store.getState().closePane("beta");
    await import("./components/NavRail.tsx");
    await mount();
    await act(async () => {
      button("Show three panes").click();
      await vi.dynamicImportSettled();
    });
    const nav = () => container.querySelector<HTMLElement>("[data-nav-overlay]");
    const pick = (id: string) =>
      act(() =>
        nav()!.querySelector<HTMLButtonElement>(`[data-thread-card="${id}"] > button`)!.click(),
      );
    expect(nav()?.textContent).toContain("Choose pane 2 of 3");
    pick("alpha");
    expect(store.getState().workspace.order).toEqual(["alpha"]);
    pick("beta");
    expect(nav()?.textContent).toContain("Choose pane 3 of 3");
    expect(store.getState().workspace.order).toEqual(["alpha", "beta"]);
    pick("gamma");
    expect(nav()).toBeNull();
    expect(store.getState().workspace.order).toEqual(["alpha", "beta", "gamma"]);
    expect(store.getState().activeThreadId).toBe("gamma");
    expect(count()).toBe("3");
  });

  it("closes a split Stage drawer for a same-pane request and restores it on return", () => {
    seed();
    store.getState().setFleetRailOpen("alpha", true);
    store.getState().jumpToAttention("alpha");
    expect(store.getState().workspace.fleetDrawer).toBe(false);
    store.getState().returnToInterruptedWork();
    expect(store.getState().workspace.fleetDrawer).toBe(true);
  });
  it("opens Fleet beside one focused chat and returns to that chat before restoring the split", async () => {
    seed();
    store.setState({
      subagentTelemetryByKey: {
        seat: makeTelemetryEntry({ key: "seat", subagentId: "seat", owningThreadId: "beta" }),
      },
    });
    await import("./components/synaptic/SynapseExecutionStage.tsx");
    await mount();
    const key = (code: string) =>
      act(() =>
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: code === "Escape" ? "Escape" : code.slice(-1),
            code,
            altKey: code !== "Escape",
            cancelable: true,
          }),
        ),
      );
    act(() => input("beta").focus());
    act(() => button("Focus current chat").click());
    await act(async () => {
      button("Toggle Fleet Rail (Ctrl+D)").click();
      await vi.dynamicImportSettled();
    });
    expect(count()).toBe("1");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    expect(container.querySelector("[data-right-panel-overlay]")).toBeNull();
    act(() => setWindowWidth(1003));
    expect(count()).toBe("1");
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    act(() => setWindowWidth(960));
    expect(container.querySelector('[data-right-panel-overlay="fleet"]')).not.toBeNull();
    key("Escape");
    expect(count()).toBe("1");
    expect(store.getState().workspace.focus).toBe(true);
    expect(container.querySelector("[data-right-panel-overlay]")).toBeNull();
    act(() => setWindowWidth(2006));
    key("Digit3");
    expect(container.querySelector("[data-synapse-execution-stage]")).not.toBeNull();
    key("Escape");
    expect(container.querySelector("[data-synapse-execution-stage]")).toBeNull();
    expect(count()).toBe("1");
    key("Escape");
    expect(store.getState().workspace.order).toEqual(["alpha", "beta", "gamma"]);
    expect(count()).toBe("3");
    expect(store.getState().workspace.fleetDrawer).toBeFalsy();
  });

  it("keeps the selected project, worktree and permissions through a Council and Grid detour", async () => {
    seed();
    const launchThread = vi.fn().mockResolvedValue({});
    store.setState({
      activeThreadId: null,
      activeThread: createInitialActiveThreadState(),
      rootThreadsById: {},
      selectedProjectFilterId: "alpha",
      workspace: { order: [null], recent: [null], count: 1, focus: false, replacement: null },
      launchThread,
      listVcsRefs: vi.fn().mockResolvedValue({ refs: [] }),
      settings: { defaultRuntimeMode: "auto", defaultThreadEnvMode: "local" } as never,
      draftsByThreadId: { __draft__: { text: "Review beta", attachments: [] } },
    });
    await import("./components/NewThreadDraft.tsx");
    await mount();
    const draft = container.querySelector<HTMLElement>('[data-chat-pane="draft"]')!;
    expect(draft?.textContent).toContain("What should we build in");
    const findButton = (label: string) =>
      Array.from(draft.querySelectorAll("button")).find((b) => b.textContent === label)!;
    act(() => draft.querySelector<HTMLButtonElement>('button[aria-label^="Project:"]')!.click());
    act(() =>
      Array.from(draft.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((b) => b.textContent?.includes("beta"))!
        .click(),
    );
    await act(async () => findButton("Project root").click());
    act(() => findButton("New worktree").click());
    act(() =>
      setNativeValue(draft.querySelector<HTMLInputElement>("#draft-custom-branch")!, "review/beta"),
    );
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    act(() => draft.querySelector<HTMLButtonElement>("button.hud-perm")!.click());
    act(() =>
      draft.querySelector<HTMLButtonElement>('[data-option-mode="approval-required"]')!.click(),
    );
    expect(draft.querySelector('button[aria-label^="Project:"]')?.textContent).toContain("beta");
    for (const key of ["c", "c", "e", "w"]) {
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            code: "Key" + key.toUpperCase(),
            altKey: true,
            cancelable: true,
          }),
        );
        await vi.dynamicImportSettled();
      });
    }
    expect(store.getState().activeLens).toBe("synapse");
    await act(async () => button("Send message (Enter)").click());
    expect(launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "beta",
        runtimeMode: "approval-required",
        workspaceStrategy: expect.objectContaining({ type: "worktree", branch: "review/beta" }),
        initialMessage: expect.objectContaining({ text: "Review beta" }),
      }),
      expect.objectContaining({ draft: expect.objectContaining({ text: "Review beta" }) }),
    );
  });

  it("owns roster edits above the focused Stage even when its wave has no mounted chat card", async () => {
    seed();
    const waveId = "run-1:wave-0";
    await import("./components/SaveRosterDialog.tsx");
    store.setState({
      subagentTelemetryByKey: {
        done: makeTelemetryEntry({
          key: "done",
          subagentId: "done",
          owningThreadId: "alpha",
          waveId,
          phase: "completed",
          completedAtMs: 1_800_000_000_000,
        }),
      },
    });
    await import("./components/synaptic/SynapseExecutionStage.tsx");
    await mount();
    act(() => input("alpha").focus());
    act(() => button("Focus current chat").click());
    await act(async () => {
      button("Toggle Fleet Rail (Ctrl+D)").click();
      await vi.dynamicImportSettled();
    });
    const save = container.querySelector<HTMLButtonElement>("[data-stage-save-roster]")!;
    expect(save).not.toBeNull();
    await act(async () => {
      save.click();
      await vi.dynamicImportSettled();
    });
    const dialog = document.querySelector('[role="dialog"][aria-label="Save as roster"]');
    expect(dialog).not.toBeNull();
    const name = dialog!.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!;
    act(() => setNativeValue(name, "My beta roster"));
    for (const key of ["a", "w", "e", "c", "q"]) {
      act(() =>
        name.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            code: "Key" + key.toUpperCase(),
            altKey: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(store.getState().activeLens).toBe("synapse");
      expect(store.getState().saveRosterTarget).toMatchObject({ threadId: "alpha", waveId });
      expect(name.isConnected).toBe(true);
      expect(name.value).toBe("My beta roster");
    }
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(store.getState().saveRosterTarget).toBeNull();
    expect(name.isConnected).toBe(false);
    expect(count()).toBe("1");
  });

  it("collapses a plan opened by Alt+T before leaving Focus, even with focus outside the drawer", async () => {
    seed();
    await import("./components/synaptic/SynapticPlanStrip.tsx");
    const id = "alpha";
    const projection = makeProjection(
      id,
      {
        runs: [makeActiveRun(id, "run-1")],
        plans: [
          {
            id: "active-plan",
            threadId: id,
            runId: "run-1",
            nodeId: "step",
            status: "active",
            kind: "todo_list",
            steps: [{ id: "a", text: "Check PRs", status: "running" }],
          },
        ],
      },
      store.getState().shell.threadsById[id],
    );
    store.setState((state) => ({ activeThread: { ...state.activeThread, projection } }));
    await mount();
    act(() => input("alpha").focus());
    act(() => button("Focus current chat").click());
    const escape = () =>
      act(() =>
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
      );
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "t", code: "KeyT", altKey: true, cancelable: true }),
      ),
    );
    expect(container.querySelector("[data-plan-drawer]")).not.toBeNull();
    escape();
    expect(container.querySelector("[data-plan-drawer]")).toBeNull();
    expect(store.getState().workspace.focus).toBe(true);
    escape();
    expect(store.getState().workspace.focus).toBe(false);
  });

  const pressCtrl = async (key: string, code: string, extra: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", {
      key,
      code,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      ...extra,
    });
    await act(async () => {
      (document.activeElement ?? window).dispatchEvent(e);
      await vi.dynamicImportSettled();
    });
    return e.defaultPrevented;
  };

  it("keeps Ctrl numbers in the selected pane's model picker until it closes", async () => {
    seed();
    await mount();
    act(() => input("beta").focus());
    expect(await pressCtrl("g", "KeyG")).toBe(true);
    const picker = () =>
      container.querySelector('[data-chat-pane="beta"] [data-model-picker-popover]');
    expect(picker()?.querySelector("[data-model-index]")).toBeTruthy();
    expect(container.querySelectorAll("[data-model-picker-popover]")).toHaveLength(1);
    expect(await pressCtrl("5", "Digit5")).toBe(true);
    expect(store.getState().activeLens).toBe("synapse");
    expect(await pressCtrl("1", "Digit1", { repeat: true })).toBe(true);
    expect(picker()).toBeTruthy();
    expect(await pressCtrl("1", "Digit1", { isComposing: true })).toBe(false);
    expect(picker()).toBeTruthy();
    expect(await pressCtrl("&", "Digit1")).toBe(true);
    expect(picker()).toBeNull();
    expect(store.getState().activeLens).toBe("synapse");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(await pressCtrl("5", "Digit5")).toBe(true);
    expect(store.getState().activeLens).toBe("grid");
  });

  it("releases picker digits before keyboard focus moves to a sibling or its composer", async () => {
    const dispatch = seed();
    await mount();
    const pickers = () => container.querySelectorAll("[data-model-picker-popover]");
    await pressCtrl("g", "KeyG");
    expect(pickers()).toHaveLength(1);
    act(() => input("beta").focus());
    expect(pickers()).toHaveLength(0);
    await pressCtrl("g", "KeyG");
    expect(pickers()).toHaveLength(1);
    dispatch.mockClear();
    await pressCtrl("1", "Digit1");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "beta", modelSelection: expect.anything() }),
    );
    await pressCtrl("g", "KeyG");
    await pressCtrl(" ", "Space");
    expect(document.activeElement).toBe(input("beta"));
    expect(pickers()).toHaveLength(0);
    await pressCtrl("3", "Digit3");
    expect(store.getState().activeLens).toBe("council");
  });

  it("never revives an open model picker after navigating to a different lens", async () => {
    seed();
    await mount();
    await pressCtrl("g", "KeyG");
    expect(container.querySelector("[data-model-picker-popover]")).not.toBeNull();
    await pressCtrl("e", "KeyE", { ctrlKey: false, altKey: true });
    expect(store.getState().activeLens).toBe("grid");
    await pressCtrl("2", "Digit2");
    expect(store.getState().activeLens).toBe("synapse");
    expect(container.querySelector("[data-model-picker-popover]")).toBeNull();
    await pressCtrl("5", "Digit5");
    expect(store.getState().activeLens).toBe("grid");
  });

  it("uses the Ctrl number row in the selected pane and gives plain editing keys to the composer", async () => {
    seed();
    await mount();
    act(() => input("beta").focus());
    act(() => setNativeValue(input("beta"), "Do not move this"));
    for (const key of ["a", "z", "x", "c", "v", "y"]) {
      expect(await pressCtrl(key, "Key" + key.toUpperCase())).toBe(false);
    }
    expect(await pressCtrl("1", "Digit1", { altKey: true })).toBe(false);
    expect(await pressCtrl("1", "Digit1", { repeat: true })).toBe(false);
    expect(await pressCtrl("1", "Digit1", { isComposing: true })).toBe(false);
    expect(await pressCtrl("&", "Digit1")).toBe(true);
    expect(store.getState().activeLens).toBe("constellation");
    expect(await pressCtrl("2", "Digit2")).toBe(true);
    expect(store.getState().activeLens).toBe("synapse");
    expect(await pressCtrl("3", "Digit3")).toBe(true);
    expect(store.getState().activeLens).toBe("council");
    expect(await pressCtrl("4", "Digit4")).toBe(true);
    expect(store.getState().activeLens).toBe("triage");
    expect(await pressCtrl("5", "Digit5")).toBe(true);
    expect(store.getState().activeLens).toBe("grid");
    expect(await pressCtrl(" ", "Space")).toBe(true);
    expect(store.getState().activeLens).toBe("synapse");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(input("beta").value).toBe("Do not move this");
    expect(await pressCtrl("ф", "KeyF", { shiftKey: true })).toBe(true);
    expect(store.getState().workspace.focus).toBe(true);
    expect(await pressCtrl("b", "KeyB")).toBe(true);
    expect(store.getState().navOverlayOpen).toBe(true);
  });

  it("uses one-hand lens keys including Cyrillic keyboard positions and preserves the selected pane", async () => {
    seed();
    await mount();
    const key = async (key: string, code: string, ctrlKey = false) =>
      act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key, code, ctrlKey, altKey: true, cancelable: true }),
        );
        await vi.dynamicImportSettled();
      });
    await key("q", "KeyQ");
    expect(store.getState().activeLens).toBe("constellation");
    await key("е", "KeyE");
    expect(store.getState().activeLens).toBe("grid");
    await key("a", "KeyA", true);
    expect(store.getState().activeLens).toBe("grid");
    await key("a", "KeyA");
    expect(store.getState().activeLens).toBe("triage");
    await key("c", "KeyC");
    expect(store.getState().activeLens).toBe("council");
    await key("w", "KeyW");
    expect(store.getState().activeLens).toBe("synapse");
    expect(store.getState().activeThreadId).toBe("alpha");
    expect(count()).toBe("3");
  });
  it("retains the original three chats on cancelled replacement, then replaces only the explicitly chosen pane", async () => {
    seed();
    await mount();
    act(() => store.getState().openThreadBeside("delta"));
    expect(
      container.querySelector('[role="dialog"][aria-label="Choose a pane to replace"]'),
    ).not.toBeNull();
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(store.getState().workspace.replacement).toBeNull();
    expect(store.getState().workspace.order).toEqual(["alpha", "beta", "gamma"]);
    act(() => store.getState().openThreadBeside("delta"));
    act(() =>
      container
        .querySelectorAll<HTMLButtonElement>('[aria-label="Choose a pane to replace"] button')[1]!
        .click(),
    );
    expect(store.getState().workspace.order).toEqual(["alpha", "delta", "gamma"]);
    expect(store.getState().activeThreadId).toBe("delta");
    expect(store.getState().rootThreadsById["alpha"]?.projection?.thread.projectId).toBe("alpha");
  });
  it("restores a Focus detour without reviving removed siblings or stale replacement prompts", () => {
    seed();
    const { toggleFocus, openThreadBeside, jumpToAttention, returnToInterruptedWork } =
      store.getState();
    toggleFocus();
    openThreadBeside("delta");
    jumpToAttention("delta");
    expect(store.getState().activeThreadId).toBe("delta");
    store.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          alpha: state.shell.threadsById.alpha!,
          gamma: state.shell.threadsById.gamma!,
          delta: state.shell.threadsById.delta!,
        },
      },
    }));
    returnToInterruptedWork();
    expect(store.getState().workspace).toMatchObject({
      focus: true,
      replacement: null,
      order: ["alpha", "gamma"],
      count: 2,
    });
    expect(store.getState().activeThreadId).toBe("alpha");
    expect(Object.keys(store.getState().rootThreadsById)).toEqual(["gamma"]);
  });

  it("keeps the live sibling when returning to a deleted origin", () => {
    seed();
    store.getState().jumpToAttention("delta");
    store.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: { beta: state.shell.threadsById.beta!, delta: state.shell.threadsById.delta! },
      },
    }));
    store.getState().returnToInterruptedWork();
    expect(store.getState().activeThreadId).toBe("beta");
    expect(store.getState().workspace.order).toEqual(["beta"]);
    expect(store.getState().attentionReturnPoint).toBeNull();
    expect(store.getState().lastError).toContain("no longer available");
  });
  it("returns from Triage to the exact composer and caret after a cross-project interruption", async () => {
    const dispatch = seed();
    await mount();
    act(() => input("beta").focus());
    act(() => setNativeValue(input("beta"), "Keep these words intact"));
    input("beta").setSelectionRange(5, 10, "backward");
    const ctrl = async (key: string, code: string, shiftKey = false) => {
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            code,
            ctrlKey: true,
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
        await vi.dynamicImportSettled();
      });
    };
    await ctrl("4", "Digit4");
    expect(store.getState().activeLens).toBe("triage");
    expect(store.getState().attentionReturnPoint?.threadId).toBe("beta");
    act(() => store.getState().jumpToAttention("alpha"));
    act(() => input("alpha").focus());
    await ctrl("S", "KeyS", true);
    expect(store.getState().activeThreadId).toBe("beta");
    expect(document.activeElement).toBe(input("beta"));
    expect(input("beta").value).toBe("Keep these words intact");
    expect([
      input("beta").selectionStart,
      input("beta").selectionEnd,
      input("beta").selectionDirection,
    ]).toEqual([5, 10, "backward"]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("restores the exact Council seats on a direct Triage detour and drops an abandoned visit", async () => {
    seed();
    const seats = ["seat-a", "seat-b", "seat-c"].map((key, index) =>
      makeTelemetryEntry({
        key,
        subagentId: key,
        owningThreadId: "alpha",
        waveId: "wave-name",
        seatIndex: index,
      }),
    );
    store.setState({ subagentTelemetryByKey: Object.fromEntries(seats.map((s) => [s.key, s])) });
    const keys = ["seat-b", "seat-c"];
    store.getState().openCompareWithKeys("alpha", keys);
    store.getState().setActiveLens("triage");
    store.getState().returnToInterruptedWork();
    expect(store.getState().activeLens).toBe("council");
    expect(store.getState().compareOpen).toBe(true);
    expect(store.getState().compareSeatKeysByThreadId.alpha).toEqual(keys);
    store.getState().setActiveLens("triage");
    store.getState().setActiveLens("grid");
    expect(store.getState().attentionReturnPoint).toBeNull();
  });
  it("uses the same drawer policy for the palette and physical shortcuts in a split", async () => {
    seed();
    await import("./components/CommandPalette.tsx");
    await import("./components/NavRail.tsx");
    await import("./components/FleetRail.tsx");
    await mount();
    act(() => setWindowWidth(1472));
    const choose = async (name: string) => {
      await act(async () => {
        store.getState().setCommandPaletteOpen(true);
        await vi.dynamicImportSettled();
      });
      const option = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (item) => item.textContent?.includes(name),
      );
      expect(option).toBeDefined();
      await act(async () => {
        option!.click();
        await vi.dynamicImportSettled();
      });
    };
    await choose("Toggle Navigation Rail");
    expect(store.getState().navOverlayOpen).toBe(true);
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyB", key: "b", cancelable: true }),
      ),
    );
    expect(store.getState().navOverlayOpen).toBe(false);
    await choose("Toggle Fleet Rail");
    expect(store.getState().workspace.fleetDrawer).toBe(true);
    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { altKey: true, code: "Digit3", key: "3", cancelable: true }),
      ),
    );
    expect(store.getState().workspace.fleetDrawer).toBe(false);
    expect(count()).toBe("3");
  });
  it("binds a completed draft to the original slot while another conversation has focus", () => {
    seed();
    const { selectThread, completeDraftLaunch } = store.getState();
    selectThread(null);
    selectThread("beta");
    completeDraftLaunch("delta");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(store.getState().activeThread.projection?.thread.id).toBe("beta");
    expect(store.getState().workspace.order).toEqual(["delta", "beta", "gamma"]);
    expect(store.getState().workspace.replacement).toBeNull();
    expect(store.getState().rootThreadsById.delta?.threadId).toBe("delta");
    expect(store.getState().rootThreadsById.gamma?.projection?.thread.id).toBe("gamma");
  });
  it("retains an unsaved roster through a workspace detour and restores the selected conversation", async () => {
    seed();
    await import("./components/synaptic/NeuralGridView.tsx");
    store.setState({ activeLens: "grid" });
    await mount();
    const create = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("New Roster"),
    )!;
    act(() => create.click());
    const name = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!;
    act(() => setNativeValue(name(), "Ship review"));
    act(() => store.getState().setActiveLens("synapse"));
    expect(count()).toBe("3");
    act(() => store.getState().setActiveLens("grid"));
    expect(name().value).toBe("Ship review");
    expect(store.getState().activeThreadId).toBe("alpha");
  });
  it("keeps Constellation selection and scope when tracing a provider to Grid and back", async () => {
    seed();
    await import("./components/synaptic/ConstellationView.tsx");
    await import("./components/synaptic/NeuralGridView.tsx");
    store.setState({ activeLens: "constellation", selectedProjectFilterId: "beta" });
    await mount();
    const scope = () => container.querySelector<HTMLElement>('[data-slot="constellation-scope"]')!;
    const inspector = () =>
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')!;
    expect(container.querySelector('[data-slot="constellation-project-filter"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-hud"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-star-id="thread:beta"]')!.click());
    act(() =>
      Array.from(scope().querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === "All")!
        .click(),
    );
    expect(inspector().dataset.selection).toBe("thread:beta");
    await act(async () => {
      inspector().querySelector<HTMLButtonElement>("[data-provider]")!.click();
      await vi.dynamicImportSettled();
    });
    expect(store.getState().activeLens).toBe("grid");
    act(() => store.getState().setActiveLens("constellation"));
    expect(store.getState().selectedProjectFilterId).toBe("beta");
    expect(scope().querySelector('[aria-pressed="true"]')?.textContent).toBe("All");
    expect(inspector().dataset.selection).toBe("thread:beta");
    expect(store.getState().activeThreadId).toBe("alpha");
  });
  it("does not activate an unrelated conversation when closing its pane", async () => {
    seed();
    await mount();
    act(() => button("Close pane 3").click());
    expect(store.getState().activeThreadId).toBe("alpha");
    expect(store.getState().workspace.order).toEqual(["alpha", "beta"]);
    act(() =>
      store.setState((s) => ({
        rootThreadsById: {
          beta: { ...s.rootThreadsById.beta!, unavailable: true, error: "Thread unavailable" },
        },
      })),
    );
    expect(button("Close pane 2")).toBeTruthy();
  });

  it("keeps Threads and Focus/Two/Three in fixed dock slots across lenses and drafts", async () => {
    seed();
    store.getState().closePane("gamma");
    await import("./components/synaptic/ConstellationView.tsx");
    await import("./components/NewThreadDraft.tsx");
    await mount();

    const dockLeftLabels = () => {
      const strip = container.querySelector<HTMLElement>('[data-slot="synaptic-dock"]')!;
      return Array.from(strip.querySelectorAll<HTMLButtonElement>("button.syn-strip-btn"))
        .filter((btn) => !btn.closest(".syn-strip-end") && !btn.closest(".syn-pane-tabs"))
        .map((btn) => btn.textContent?.trim());
    };

    expect(dockLeftLabels()).toEqual(["Threads", "Focus", "Two", "Three"]);
    expect(button("Show two panes").getAttribute("aria-pressed")).toBe("true");
    expect(button("Focus current chat").disabled).toBe(false);

    // Switching to Constellation keeps the exact same fixed slots with no Workspace swap.
    await act(async () => {
      store.getState().setActiveLens("constellation");
      await vi.dynamicImportSettled();
    });
    expect(dockLeftLabels()).toEqual(["Threads", "Focus", "Two", "Three"]);
    expect(container.querySelector('[aria-label^="Back to workspace"]')).toBeNull();
    expect(button("Show two panes").getAttribute("aria-pressed")).toBe("false");

    // Clicking Two from Constellation returns straight to the two-pane Synapse workspace.
    act(() => button("Show two panes").click());
    expect(store.getState().activeLens).toBe("synapse");
    expect(button("Show two panes").getAttribute("aria-pressed")).toBe("true");

    // Clicking Focus from Constellation returns to Synapse in Focus mode.
    act(() => store.getState().setActiveLens("constellation"));
    act(() => button("Focus current chat").click());
    expect(store.getState().activeLens).toBe("synapse");
    expect(store.getState().workspace.focus).toBe(true);
    act(() => store.getState().toggleFocus());

    // Selecting a New Thread draft disables Focus in place rather than removing its slot.
    act(() => store.getState().selectThread(null));
    expect(dockLeftLabels()).toEqual(["Threads", "Focus", "Two", "Three"]);
    expect(button("Focus current chat").disabled).toBe(true);
  });
});

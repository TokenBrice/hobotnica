import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, it, expect, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { useCockpitStore as store } from "./state/cockpitStore.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  makeClaudeProvider,
  makeProject,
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
      act(() => input(id).focus());
      act(() => setNativeValue(input(id), "message to " + id));
      expect(store.getState().activeThreadId).toBe(id);
    }
    expect(input("alpha").value).toBe("message to alpha");
    act(() => button("Focus pane 2").click());
    expect(count()).toBe("1");
    expect(store.getState().activeThreadId).toBe("beta");
    expect(container.querySelector("[data-chat-focus]")).not.toBeNull();
    act(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
    );
    expect(count()).toBe("3");
    act(() => setWindowWidth(990));
    expect(count()).toBe("2");
    act(() => setWindowWidth(390));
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
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-grid-mode-toggle="preview"]')!.click(),
    );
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
});

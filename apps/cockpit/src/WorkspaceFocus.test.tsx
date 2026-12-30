import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { soloWorkspace } from "./state/chatWorkspace.ts";
import type { ChatWorkspace } from "./state/workspaceTypes.ts";
import { useCockpitStore as store } from "./state/cockpitStore.ts";
import { dismissFocusPanel } from "./state/workspaceCommands.ts";
import { createInitialShellState } from "./state/shellReducer.ts";
import { createInitialActiveThreadState } from "./state/threadSync.ts";
import {
  makeClaudeProvider,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  setWindowWidth,
  useCockpitTestRoot,
} from "./testUtils/cockpitFixtures.ts";

const IDS = ["alpha", "beta", "gamma"] as const;

describe("Focus scopes its Stage and inspection", () => {
  let root: Root;
  let container: HTMLElement;
  useCockpitTestRoot((view) => ({ root, container } = view), {
    windowWidth: 2006,
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  function seed(workspace: ChatWorkspace) {
    const projectsById = Object.fromEntries(
      IDS.map((id) => [id, makeProject({ id, title: id, workspaceRoot: "/repo/" + id })]),
    );
    const threadsById = Object.fromEntries(
      IDS.map((id) => [
        id,
        makeThreadShell(id, {
          projectId: id,
          title: "Review " + id,
          ...(id === "alpha" ? { activeSubagentCount: 2 } : {}),
        }),
      ]),
    );
    const session = (threadId: string) => ({
      ...createInitialActiveThreadState(),
      threadId,
      synchronized: true,
      projection: makeProjection(threadId, {}, threadsById[threadId]),
    });
    const child = (n: number) =>
      makeTelemetryEntry(
        {
          key: `child-${n}`,
          subagentId: `sub-${n}`,
          owningThreadId: "alpha",
          childThreadId: `child-${n}`,
          title: `Reviewer ${n}`,
          startedAtMs: 1_700_000_000_000 + n * 1_000,
        },
        1_700_000_000_000,
      );
    store.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      shell: { ...createInitialShellState(), synchronized: true, projectsById, threadsById },
      providers: [makeClaudeProvider()],
      activeThreadId: "alpha",
      activeThread: session("alpha"),
      workspace,
      rootThreadsById: Object.fromEntries(
        workspace.order
          .filter((id) => id !== "alpha" && id !== null)
          .map((id) => [id, session(id!)]),
      ),
      subagentTelemetryByKey: { "child-1": child(1), "child-2": child(2) },
      fleetOpenByThreadId: { alpha: false },
    });
  }
  async function mount() {
    await import("./components/ChatPane.tsx");
    await import("./components/FleetRail.tsx");
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });
  }
  const press = (init: KeyboardEventInit) =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { cancelable: true, ...init }));
    });
  const preset = () =>
    container.querySelector("[data-spatial-preset]")?.getAttribute("data-spatial-preset");
  const overlay = (kind: "fleet" | "inspector") =>
    container.querySelector(`[data-right-panel-overlay="${kind}"]`);
  const split: ChatWorkspace = {
    order: [...IDS],
    recent: [...IDS],
    count: 3,
    focus: false,
    replacement: null,
  };

  it("releases an inspection opened in Focus when Focus exits over an unpinned split", async () => {
    seed(split);
    await mount();
    act(() => store.getState().toggleFocus());
    press({ code: "Digit4", key: "4", altKey: true });
    expect(store.getState().inspectedChild.target).not.toBeNull();
    expect(preset()).toBe("inspect");

    act(() => store.getState().toggleFocus());
    expect(store.getState().workspace.focus).toBe(false);
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(overlay("inspector")).toBeNull();
    expect(preset()).toBe("solo");
  });

  it("restores the inspection that Focus hid once Focus exits", async () => {
    seed(split);
    await mount();
    const target = (n: number) => ({
      key: `child-${n}`,
      owningThreadId: "alpha",
      subagentId: `sub-${n}`,
      childThreadId: `child-${n}`,
      origin: "app_owned" as const,
    });
    act(() => store.getState().inspectSubagent(target(1)));
    act(() => store.getState().toggleFocus());
    expect(preset()).toBe("solo");
    act(() => store.getState().inspectSubagent(target(2)));
    expect(preset()).toBe("inspect");

    act(() => store.getState().toggleFocus());
    expect(store.getState().inspectedChild.target?.key).toBe("child-1");
    expect(store.getState().workspace).not.toHaveProperty("focusReturn");
  });

  it("returns to the chat at half-tile width when Orchestrate follows an Inspect toggle", async () => {
    seed(split);
    setWindowWidth(960);
    await mount();
    act(() => store.getState().toggleFocus());
    press({ code: "BracketRight", key: "]", altKey: true });
    expect(overlay("inspector")).not.toBeNull();

    press({ code: "BracketRight", key: "]", altKey: true });
    expect(overlay("inspector")).toBeNull();
    expect(overlay("fleet")).toBeNull();
    expect(preset()).toBe("solo");

    // Nothing is on screen, so Escape leaves Focus instead of clearing the hidden inspection.
    expect(dismissFocusPanel(store.getState())).toBe(false);
    act(() => store.getState().toggleFocus());
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(overlay("fleet")).toBeNull();
    expect(overlay("inspector")).toBeNull();
  });

  it("keeps a Fleet opened in Focus independent of inspecting it", async () => {
    seed(split);
    setWindowWidth(960);
    await mount();
    act(() => store.getState().toggleFocus());
    press({ code: "Digit3", key: "3", altKey: true });
    expect(overlay("fleet")).not.toBeNull();
    press({ code: "BracketRight", key: "]", altKey: true });
    expect(overlay("inspector")).not.toBeNull();
    press({ code: "BracketRight", key: "]", altKey: true });
    expect(overlay("fleet")).not.toBeNull();
    expect(store.getState().workspace.focus).toBe(true);

    act(() => expect(dismissFocusPanel(store.getState())).toBe(true));
    expect(overlay("fleet")).toBeNull();
    expect(dismissFocusPanel(store.getState())).toBe(false);
  });

  it("dismisses the inline Inspector before a Fleet asked for in Focus", async () => {
    seed(soloWorkspace("alpha"));
    await mount();
    act(() => store.getState().toggleFocus());
    act(() => store.getState().setFleetRailOpen("alpha", true));
    press({ code: "Digit4", key: "4", altKey: true });
    expect(preset()).toBe("inspect");
    expect(overlay("inspector")).toBeNull();

    act(() => expect(dismissFocusPanel(store.getState())).toBe(true));
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(preset()).toBe("fleet");
    act(() => expect(dismissFocusPanel(store.getState())).toBe(true));
    expect(preset()).toBe("solo");
    expect(store.getState().workspace.focus).toBe(true);
  });

  it("keeps an inspection hidden by Focus hidden across an attention detour", async () => {
    seed(soloWorkspace("alpha"));
    await mount();
    act(() =>
      store.getState().inspectSubagent({
        key: "child-1",
        owningThreadId: "alpha",
        subagentId: "sub-1",
        childThreadId: "child-1",
        origin: "app_owned",
      }),
    );
    expect(preset()).toBe("inspect");
    act(() => store.getState().toggleFocus());
    expect(preset()).toBe("solo");

    act(() => store.getState().jumpToAttention("beta"));
    expect(store.getState().activeThreadId).toBe("beta");
    press({ code: "KeyR", key: "r", altKey: true });
    expect(store.getState().activeThreadId).toBe("alpha");
    expect(store.getState().workspace.focus).toBe(true);
    expect(store.getState().inspectedChild.target?.key).toBe("child-1");
    expect(preset()).toBe("solo");
    expect(overlay("inspector")).toBeNull();

    act(() => store.getState().revealFocusInspector());
    expect(preset()).toBe("inspect");
    act(() => expect(dismissFocusPanel(store.getState())).toBe(true));
    expect(preset()).toBe("solo");
    expect(store.getState().workspace.focusFleetOpen).not.toBe(true);

    act(() => store.getState().toggleFocus());
    expect(store.getState().inspectedChild.target?.key).toBe("child-1");
    expect(preset()).toBe("inspect");
  });
});

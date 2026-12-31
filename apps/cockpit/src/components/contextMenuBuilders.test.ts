import type {
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { ContextMenuItem, ContextMenuPayload } from "../state/contextMenu.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { resolveContextMenuContent } from "./contextMenuBuilders.ts";
import { makeNamedProject, makeNavThread } from "../testUtils/cockpitDataFixtures.ts";

const T0 = "2026-11-28T00:00:00.000Z";

function makeMenuThread(
  id: string,
  overrides: Partial<WireOrchestrationV2ThreadShell> = {},
): WireOrchestrationV2ThreadShell {
  return makeNavThread(id, "proj-1", overrides);
}

function rowElement(attributes: Readonly<Record<string, string>>): HTMLElement {
  const el = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  return el;
}

function navRowPayload(
  rowEl: HTMLElement,
  overrides: Partial<Extract<ContextMenuPayload, { kind: "nav-row" }>> = {},
): ContextMenuPayload {
  return {
    kind: "nav-row",
    rowEl,
    onStartDraft: vi.fn(),
    onSelect: vi.fn(),
    onRename: vi.fn(),
    onRequestDelete: vi.fn(),
    ...overrides,
  };
}

function labels(items: ReadonlyArray<ContextMenuItem>): ReadonlyArray<string> {
  return items.flatMap((item) => (item.kind === "separator" ? [] : [item.label]));
}

function selectItem(items: ReadonlyArray<ContextMenuItem>, label: string): void {
  const item = items.find((entry) => entry.kind === "action" && entry.label === label);
  if (item?.kind !== "action") throw new Error(`missing action "${label}"`);
  item.onSelect();
}

describe("unified thread context menu builder", () => {
  const originalStoreState = useCockpitStore.getState();
  const dispatchCommand = vi.fn();

  beforeEach(() => {
    useCockpitStore.setState(originalStoreState, true);
    dispatchCommand.mockReset().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeNamedProject("proj-1", "Hobotnica") },
        threadsById: {
          active: makeMenuThread("active"),
          settled: makeMenuThread("settled", { settledAt: T0 }),
        },
      },
      dispatchCommand,
    });
  });

  afterEach(() => {
    useCockpitStore.setState(originalStoreState, true);
  });

  it("opens a library drawer from the workspace menu when Focus prevents pinning", () => {
    useCockpitStore.setState({
      activeThreadId: "active",
      workspace: {
        order: ["active"],
        recent: ["active"],
        count: 1,
        focus: true,
        replacement: null,
      },
      activeLens: "synapse",
    });
    const build = () =>
      resolveContextMenuContent({
        kind: "workspace",
        target: null,
        isDesktopSidebarCollapsed: false,
        onStartDraft: vi.fn(),
      });
    const show = build();
    expect(labels(show.items)).toContain("Show sidebar");
    selectItem(show.items, "Show sidebar");
    expect(useCockpitStore.getState().navOverlayOpen).toBe(true);
    selectItem(build().items, "Hide sidebar");
    expect(useCockpitStore.getState().navOverlayOpen).toBe(false);
    expect(useCockpitStore.getState().workspace.focus).toBe(true);
  });
  it("offers Settle or Move to active without Pin, Snooze, or Project settings", () => {
    const settled = resolveContextMenuContent(
      navRowPayload(rowElement({ "data-settled-thread-row": "settled" })),
    );
    expect(labels(settled.items)).toContain("Move to active");

    for (const payload of [
      navRowPayload(rowElement({ "data-thread-card": "active" })),
      { kind: "thread", threadId: "active" } as const,
    ]) {
      const menu = resolveContextMenuContent(payload);
      expect(labels(menu.items)).toContain("Settle");
      expect(labels(menu.items)).not.toContain("Pin thread");
      expect(labels(menu.items)).not.toContain("Snooze");
      expect(labels(menu.items)).not.toContain("Project settings");
      expect(labels(menu.items)).not.toContain("Unsettle thread");
    }
  });

  it("adds keyboard reorder actions only where the row can move", () => {
    const onMove = vi.fn();
    const row = rowElement({ "data-thread-card": "active" });
    const middle = resolveContextMenuContent(
      navRowPayload(row, { reorder: { canMoveUp: true, canMoveDown: true, onMove } }),
    );
    expect(labels(middle.items)).toEqual(
      expect.arrayContaining(["Move to top", "Move up", "Move down"]),
    );
    selectItem(middle.items, "Move to top");
    selectItem(middle.items, "Move up");
    selectItem(middle.items, "Move down");
    expect(onMove.mock.calls.map(([move]) => move)).toEqual(["top", "up", "down"]);

    const first = resolveContextMenuContent(
      navRowPayload(row, { reorder: { canMoveUp: false, canMoveDown: true, onMove } }),
    );
    expect(labels(first.items)).not.toContain("Move up");
    expect(labels(first.items)).not.toContain("Move to top");
    expect(labels(first.items)).toContain("Move down");

    const unordered = resolveContextMenuContent(navRowPayload(row));
    expect(labels(unordered.items).some((label) => label.startsWith("Move "))).toBe(false);
  });

  describe("Chief of Staff", () => {
    const cosLabels = (items: ReadonlyArray<ContextMenuItem>) =>
      labels(items).filter((label) => label.includes("Chief of Staff"));
    const setThreads = (...threads: ReadonlyArray<WireOrchestrationV2ThreadShell>) =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
      }));
    const rowMenu = (id: string, overrides = {}) =>
      resolveContextMenuContent(navRowPayload(rowElement({ "data-thread-card": id }), overrides))
        .items;

    it("offers the roles the thread does not hold and removal once it holds one", () => {
      setThreads(
        makeMenuThread("plain"),
        makeMenuThread("project", { chiefOfStaffScope: "project" }),
        makeMenuThread("global", { chiefOfStaffScope: "global" }),
      );
      expect(cosLabels(rowMenu("plain"))).toEqual([
        "Set as Project Chief of Staff",
        "Set as Global Chief of Staff",
      ]);
      expect(cosLabels(rowMenu("project"))).toEqual([
        "Set as Global Chief of Staff",
        "Remove Chief of Staff",
      ]);
      expect(cosLabels(rowMenu("global"))).toEqual([
        "Set as Project Chief of Staff",
        "Remove Chief of Staff",
      ]);
    });

    it("offers no role on threads that cannot hold one", () => {
      const lineage = makeMenuThread("base").lineage;
      setThreads(
        makeMenuThread("subagent", { lineage: { ...lineage, relationshipToParent: "subagent" } }),
        makeMenuThread("side", { lineage: { ...lineage, sideChat: true } }),
        makeMenuThread("step", { lineage: { ...lineage, workflowStep: true } }),
        makeMenuThread("archived", { archivedAt: T0 }),
      );
      for (const id of ["subagent", "side", "step", "archived"]) {
        expect(labels(rowMenu(id))).toContain("Settle");
        expect(cosLabels(rowMenu(id))).toEqual([]);
      }
    });

    it("hides reorder and auto-settle on a pinned thread", () => {
      setThreads(makeMenuThread("chief", { chiefOfStaffScope: "project" }));
      const items = labels(
        rowMenu("chief", { reorder: { canMoveUp: true, canMoveDown: true, onMove: vi.fn() } }),
      );
      for (const hidden of ["Move to top", "Move up", "Move down", "Auto-settle behavior"]) {
        expect(items).not.toContain(hidden);
      }
      expect(items).toContain("Copy");
    });

    it("dispatches a free role and removal immediately, and asks the row before replacing", () => {
      const onRequestChiefOfStaffReplace = vi.fn();
      const overrides = { onRequestChiefOfStaffReplace };
      setThreads(
        makeMenuThread("holder", { chiefOfStaffScope: "project" }),
        makeMenuThread("plain"),
      );
      selectItem(rowMenu("plain", overrides), "Set as Global Chief of Staff");
      expect(dispatchCommand).toHaveBeenLastCalledWith({
        type: "thread.chief-of-staff.set",
        commandId: expect.any(String),
        threadId: "plain",
        scope: "global",
      });
      selectItem(rowMenu("holder", overrides), "Remove Chief of Staff");
      expect(dispatchCommand).toHaveBeenLastCalledWith(
        expect.objectContaining({ threadId: "holder", scope: null }),
      );
      expect(onRequestChiefOfStaffReplace).not.toHaveBeenCalled();

      dispatchCommand.mockClear();
      selectItem(rowMenu("plain", overrides), "Set as Project Chief of Staff");
      expect(onRequestChiefOfStaffReplace).toHaveBeenCalledWith("plain", "project");
      expect(dispatchCommand).not.toHaveBeenCalled();
    });

    it("names the current holder in a submenu when the menu has no row to confirm in", () => {
      setThreads(
        makeMenuThread("holder", { title: "Old Chief", chiefOfStaffScope: "project" }),
        makeMenuThread("plain"),
      );
      const { items } = resolveContextMenuContent({ kind: "thread", threadId: "plain" });
      const submenu = items.find((item) => item.id === "chief-of-staff-project");
      if (submenu?.kind !== "submenu") throw new Error("missing replacement submenu");
      selectItem(submenu.items, "Replace Old Chief as Project Chief of Staff?");
      expect(dispatchCommand).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "plain", scope: "project" }),
      );
    });

    it("offers the missions filter on a Chief of Staff row and clears it once active", () => {
      setThreads(
        makeMenuThread("chief", { title: "Fleet command", chiefOfStaffScope: "global" }),
        makeMenuThread("plain"),
      );
      const onToggle = vi.fn();
      const withFilter = (id: string, active: boolean) =>
        rowMenu(id, { missionFilter: { active, onToggle } });
      selectItem(withFilter("chief", false), "Filter to missions from Fleet command");
      selectItem(withFilter("chief", true), "Clear missions filter");
      expect(onToggle).toHaveBeenCalledTimes(2);

      const offered = (items: ReadonlyArray<ContextMenuItem>) =>
        items.some((item) => item.id === "filter-missions");
      expect(offered(rowMenu("chief"))).toBe(false);
      expect(offered(withFilter("plain", false))).toBe(false);
    });

    it("never replaces a holder that took the role while the header menu was open", () => {
      const openHeaderMenu = () => {
        const { items } = resolveContextMenuContent({ kind: "thread", threadId: "plain" });
        return items.find((item) => item.id === "chief-of-staff-project")!;
      };
      const holder = (id: string, title: string) =>
        makeMenuThread(id, { title, chiefOfStaffScope: "project" });
      const plain = makeMenuThread("plain");

      setThreads(holder("old", "Old Chief"), plain);
      const submenu = openHeaderMenu();
      if (submenu.kind !== "submenu") throw new Error("missing replacement submenu");
      setThreads(holder("next", "New Chief"), plain);
      const raceError =
        "The Chief of Staff role changed before you confirmed. New Chief holds it now, so nothing was replaced.";
      useCockpitStore.setState({ lastError: null });
      selectItem(submenu.items, "Replace Old Chief as Project Chief of Staff?");
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(useCockpitStore.getState().lastError).toBe(raceError);

      setThreads(plain);
      const free = openHeaderMenu();
      setThreads(holder("next", "New Chief"), plain);
      useCockpitStore.setState({ lastError: null });
      selectItem([free], "Set as Project Chief of Staff");
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(useCockpitStore.getState().lastError).toBe(raceError);

      // The named holder stepping down displaces nobody.
      setThreads(plain);
      selectItem(submenu.items, "Replace Old Chief as Project Chief of Staff?");
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
    });

    it("reports a rejected change through lastError in the chosen language", async () => {
      dispatchCommand.mockRejectedValue(new Error("Thread is archived."));
      const setRole = () => useCockpitStore.getState().setThreadChiefOfStaff("active", "global");
      await setRole();
      expect(useCockpitStore.getState().lastError).toBe(
        "Could not update Chief of Staff role: Thread is archived.",
      );
      await setLanguage("sr-Cyrl");
      try {
        await setRole();
        expect(useCockpitStore.getState().lastError).toBe(
          "Није могуће ажурирати улогу шефа кабинета: Thread is archived.",
        );
      } finally {
        await setLanguage("en");
      }
    });
  });

  it("localizes built-in labels in Serbian while copied values, payloads, and project names stay verbatim", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const remoteRow = rowElement({
      "data-remote-active-row": "remote-1",
      "data-remote-project": "proj-1",
    });
    await setLanguage("sr-Cyrl");
    try {
      const remote = resolveContextMenuContent(navRowPayload(remoteRow));
      expect(remote.label).toBe("Радње за Нит без наслова");
      expect(labels(remote.items)).toEqual([
        "Отвори нит",
        "Филтрирај по пројекту Hobotnica",
        "Копирај",
      ]);
      const copy = remote.items.find((item) => item.kind === "submenu");
      if (copy?.kind !== "submenu") throw new Error("missing copy submenu");
      selectItem(copy.items, "Наслов нити");
      expect(writeText).toHaveBeenLastCalledWith("Untitled thread");
      selectItem(copy.items, "ID нити");
      expect(writeText).toHaveBeenLastCalledWith("remote-1");

      const menu = resolveContextMenuContent(
        navRowPayload(rowElement({ "data-thread-card": "active" })),
      );
      expect(labels(menu.items)).toEqual(
        expect.arrayContaining([
          "Нова нит у пројекту Hobotnica",
          "Заврши",
          "Преименуј нит",
          "Аутоматско завршавање",
          "Обриши",
        ]),
      );
      selectItem(menu.items, "Заврши");
      expect(dispatchCommand).toHaveBeenLastCalledWith({
        type: "thread.settle",
        commandId: expect.any(String),
        threadId: "active",
      });
    } finally {
      await setLanguage("en");
    }
    const english = resolveContextMenuContent(navRowPayload(remoteRow));
    expect(english.label).toBe("Actions for Untitled thread");
    expect(labels(english.items)).toEqual(["Open thread", "Filter by Hobotnica", "Copy"]);
  });

  it("copies inherited fork messages found only in visibleTurnItems", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const inherited = {
      id: "parent-msg-1",
      type: "user_message",
      text: "Inherited parent prompt",
      updatedAt: T0,
    };
    useCockpitStore.setState({
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "active",
        projection: {
          thread: { ...makeMenuThread("active"), lastVisitedAt: null },
          turnItems: [],
          visibleTurnItems: [
            {
              position: 0,
              visibility: "inherited",
              sourceThreadId: "parent",
              sourceItemId: "parent-msg-1",
              item: inherited,
            },
          ],
        } as unknown as WireOrchestrationV2ThreadProjection,
      },
    });

    const messageEl = document.createElement("div");
    messageEl.setAttribute("data-message-role", "user");
    messageEl.setAttribute("data-message-item-id", "parent-msg-1");
    const menu = resolveContextMenuContent({
      kind: "workspace",
      target: messageEl,
      isDesktopSidebarCollapsed: false,
      onStartDraft: vi.fn(),
    });
    expect(menu.label).toBe("Message actions");
    selectItem(menu.items, "Copy message");
    expect(writeText).toHaveBeenCalledWith("Inherited parent prompt");
  });

  it("copies responses from an inactive split pane via rootThreadsById instead of activeThread", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    useCockpitStore.setState({
      activeThreadId: "active",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "active",
        projection: {
          thread: { ...makeMenuThread("active"), lastVisitedAt: null },
          turnItems: [
            {
              id: "shared-id",
              type: "assistant_message",
              text: "Active pane response",
              updatedAt: T0,
            },
          ],
          visibleTurnItems: [],
        } as unknown as WireOrchestrationV2ThreadProjection,
      },
      rootThreadsById: {
        settled: {
          ...createInitialActiveThreadState(),
          threadId: "settled",
          projection: {
            thread: { ...makeMenuThread("settled"), lastVisitedAt: null },
            turnItems: [
              {
                id: "shared-id",
                type: "assistant_message",
                text: "Inactive split pane response",
                updatedAt: T0,
              },
            ],
            visibleTurnItems: [],
          } as unknown as WireOrchestrationV2ThreadProjection,
        },
      },
    });

    const paneEl = document.createElement("div");
    paneEl.setAttribute("data-chat-pane", "settled");
    const messageEl = document.createElement("div");
    messageEl.setAttribute("data-message-role", "assistant");
    messageEl.setAttribute("data-message-item-id", "shared-id");
    paneEl.appendChild(messageEl);

    const menu = resolveContextMenuContent({
      kind: "workspace",
      target: messageEl,
      isDesktopSidebarCollapsed: false,
      onStartDraft: vi.fn(),
    });
    expect(menu.label).toBe("Message actions");
    selectItem(menu.items, "Copy response");
    expect(writeText).toHaveBeenCalledWith("Inactive split pane response");
  });
});

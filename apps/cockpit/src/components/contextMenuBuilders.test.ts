import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import type { ContextMenuItem, ContextMenuPayload } from "../state/contextMenu.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { resolveContextMenuContent } from "./contextMenuBuilders.ts";

const T0 = "2026-11-28T00:00:00.000Z";

function makeProject(id: string, title: string): WireOrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/workspace/${id}`,
    defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeThread(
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
    branch: "main",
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
    pinnedAt: null,
    deletedAt: null,
    ...overrides,
  };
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
    nowMs: Date.parse(T0),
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
        projectsById: { "proj-1": makeProject("proj-1", "Hobotnica") },
        threadsById: {
          active: makeThread("active"),
          settled: makeThread("settled", { settledAt: T0 }),
          "settled-pinned": makeThread("settled-pinned", { settledAt: T0, pinnedAt: T0 }),
          "pinned-a": makeThread("pinned-a", { pinnedAt: T0, pinOrderKey: "a" }),
        },
      },
      dispatchCommand,
    });
  });

  afterEach(() => {
    useCockpitStore.setState(originalStoreState, true);
  });

  it("never offers Pin on settled rows but keeps Unpin for settled pinned threads, and drops Project settings", () => {
    const settled = resolveContextMenuContent(
      navRowPayload(rowElement({ "data-settled-thread-row": "settled" })),
    );
    expect(labels(settled.items)).not.toContain("Pin thread");
    expect(labels(settled.items)).toContain("Move to active");
    expect(labels(settled.items)).not.toContain("Snooze");

    const settledPinned = resolveContextMenuContent({ kind: "thread", threadId: "settled-pinned" });
    expect(labels(settledPinned.items)).toContain("Unpin thread");

    for (const payload of [
      navRowPayload(rowElement({ "data-thread-card": "active" })),
      { kind: "thread", threadId: "active" } as const,
    ]) {
      const menu = resolveContextMenuContent(payload);
      expect(labels(menu.items)).toContain("Pin thread");
      expect(labels(menu.items)).toContain("Settle");
      expect(labels(menu.items)).not.toContain("Project settings");
      expect(labels(menu.items)).not.toContain("Unsettle thread");
    }
  });

  it("always sends a top-of-pinned orderKey when pinning, even above the 'a' boundary", () => {
    for (const payload of [
      navRowPayload(rowElement({ "data-thread-card": "active" })),
      { kind: "thread", threadId: "active" } as const,
    ]) {
      dispatchCommand.mockClear();
      selectItem(resolveContextMenuContent(payload).items, "Pin thread");
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
      const command = dispatchCommand.mock.calls[0]![0] as { type: string; orderKey?: string };
      expect(command).toMatchObject({ type: "thread.pin", threadId: "active" });
      expect(command.orderKey).toBe("0n");
    }
  });

  it("computes snooze presets from the payload clock rather than the wall clock", () => {
    const nowMs = Date.parse("2026-01-05T12:00:00.000Z");
    const menu = resolveContextMenuContent(
      navRowPayload(rowElement({ "data-thread-card": "active" }), { nowMs }),
    );
    const snooze = menu.items.find((item) => item.kind === "submenu" && item.label === "Snooze");
    if (snooze?.kind !== "submenu") throw new Error("missing Snooze submenu");
    selectItem(snooze.items, "For 1 hour");
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.snooze",
        threadId: "active",
        snoozedUntil: new Date(nowMs + 60 * 60 * 1_000).toISOString(),
      }),
    );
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
          thread: { ...makeThread("active"), lastVisitedAt: null },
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
});

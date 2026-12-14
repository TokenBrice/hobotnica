import { describe, expect, it, vi } from "vite-plus/test";

import { sourceText } from "../i18n/index.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import {
  buildQuickActions,
  buildThreadActions,
  buildWorkspaceActionEntries,
  filterQuickActions,
  type PaletteWorkspaceActions,
} from "./paletteQuickActions.ts";

function makeQuickHandlers() {
  return {
    onNewThread: vi.fn(),
    onAddProject: vi.fn(),
    onOpenSettings: vi.fn(),
    onToggleNav: vi.fn(),
    onToggleFleet: vi.fn(),
    onJumpNeedsYou: vi.fn(),
    onOpenLens: vi.fn(),
    onReturnToInterruptedWork: vi.fn(),
    onDismissReturnPoint: vi.fn(),
    onToggleTasklist: vi.fn(),
    onToggleCompare: vi.fn(),
    onToggleHalfTile: vi.fn(),
    onRefreshProviders: vi.fn(),
  };
}

describe("paletteQuickActions", () => {
  it("gates thread-dependent and return-point quick actions", () => {
    const idleActions = buildQuickActions({
      hasActiveThread: false,
      hasVisiblePlan: false,
      hasReturnPoint: false,
      compareOpen: false,
      compareCandidateCount: 0,
      handlers: makeQuickHandlers(),
      t: sourceText,
    });

    const byId = new Map(idleActions.map((action) => [action.id, action]));
    expect(byId.get("action:toggle-fleet")?.disabled).toBe(true);
    expect(byId.get("action:toggle-tasklist")?.disabled).toBe(true);
    expect(byId.get("action:toggle-compare")?.disabled).toBe(true);
    expect(byId.get("action:toggle-half-tile")?.disabled).toBe(true);
    expect(byId.get("action:attention-return")?.disabled).toBe(true);
    expect(byId.has("action:dismiss-attention-return")).toBe(false);

    const activeActions = buildQuickActions({
      hasActiveThread: true,
      hasVisiblePlan: true,
      hasReturnPoint: true,
      compareOpen: false,
      compareCandidateCount: 2,
      handlers: makeQuickHandlers(),
      t: sourceText,
    });
    const activeById = new Map(activeActions.map((action) => [action.id, action]));
    expect(activeById.get("action:toggle-fleet")?.disabled).toBe(false);
    expect(activeById.get("action:toggle-tasklist")?.disabled).toBe(false);
    expect(activeById.get("action:toggle-compare")?.disabled).toBe(false);
    expect(activeById.get("action:attention-return")?.disabled).toBe(false);
    expect(activeById.has("action:dismiss-attention-return")).toBe(true);
  });

  it("switches settle action copy and gates open-in-editor on workspace cwd", () => {
    const onOpenModelPicker = vi.fn();
    const draftOnly = buildThreadActions({
      activeThread: null,
      activeThreadCwd: null,
      onOpenModelPicker,
      onToggleSettle: vi.fn(),
      onForkThread: vi.fn(),
      onOpenInEditor: vi.fn(),
      t: sourceText,
    });
    expect(draftOnly.map((action) => action.id)).toEqual(["action:switch-model"]);

    const onToggleSettle = vi.fn();
    const settledActions = buildThreadActions({
      activeThread: {
        id: "thread-1",
        settledAt: "2026-01-01T00:00:00Z",
        settledOverride: null,
      },
      activeThreadCwd: null,
      onOpenModelPicker: undefined,
      onToggleSettle,
      onForkThread: vi.fn(),
      onOpenInEditor: vi.fn(),
      t: sourceText,
    });
    const settleAction = settledActions.find((action) => action.id === "action:toggle-settle");
    expect(settleAction?.label).toBe("Move thread to active");
    expect(settleAction?.icon).toBe("archive-restore");
    settleAction?.run();
    expect(onToggleSettle).toHaveBeenCalledWith("thread-1", true);

    const editorAction = settledActions.find((action) => action.id === "action:open-in-editor");
    expect(editorAction?.disabled).toBe(true);
  });

  it("closes the palette before invoking workspace actions and filters by label, sourceLabel, keywords, or shortcut", () => {
    const order: string[] = [];
    const close = () => order.push("close");
    const workspaceActions: PaletteWorkspaceActions = {
      focusMode: false,
      toggleFocus: () => order.push("toggleFocus"),
      setPaneCount: (count) => order.push(`panes:${count}`),
      cyclePane: (dir) => order.push(`cycle:${dir}`),
      openBeside: vi.fn(),
    };

    const entries = buildWorkspaceActionEntries({
      workspaceActions,
      hasActiveThread: true,
      close,
      t: sourceText,
    });
    const twoPanes = entries.find((entry) => entry.id === "action:panes-two");
    twoPanes?.run();
    expect(order).toEqual(["close", "panes:2"]);

    const translated: ReadonlyArray<ReturnType<typeof buildWorkspaceActionEntries>[number]> = [
      {
        ...entries[0]!,
        label: "Фокусирај тренутни разговор",
        sourceLabel: "Focus current chat",
      },
    ];
    expect(filterQuickActions(translated, "focus current")).toHaveLength(1);
    expect(filterQuickActions(translated, "фокусирај")).toHaveLength(1);
    expect(filterQuickActions(translated, "zen")).toHaveLength(1);
    expect(entries[0]?.shortcut).toBe(SHORTCUT.focus);
    expect(filterQuickActions(translated, entries[0]!.shortcut!)).toHaveLength(1);
    expect(filterQuickActions(translated, "nonexistent")).toHaveLength(0);
  });
});

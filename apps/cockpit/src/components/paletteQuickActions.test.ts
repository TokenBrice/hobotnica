import { describe, expect, it, vi } from "vite-plus/test";

import { sourceText } from "../i18n/index.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import {
  buildQuickActions,
  buildThreadActions,
  buildWorkspaceActionEntries,
  filterQuickActions,
  orderSearchedActions,
  type PaletteChiefRoles,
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
    onJumpToThread: vi.fn(),
    onOpenLens: vi.fn(),
    onReturnToInterruptedWork: vi.fn(),
    onDismissReturnPoint: vi.fn(),
    onToggleTasklist: vi.fn(),
    onToggleCompare: vi.fn(),
    onToggleHalfTile: vi.fn(),
    onRefreshProviders: vi.fn(),
  };
}

function makeJumpActions(
  overrides: Partial<Parameters<typeof buildQuickActions>[0]>,
): Map<string, ReturnType<typeof buildQuickActions>[number]> {
  const actions = buildQuickActions({
    hasActiveThread: true,
    hasVisiblePlan: false,
    hasReturnPoint: false,
    compareOpen: false,
    compareCandidateCount: 0,
    globalChief: null,
    projectChief: null,
    hasProjectInView: true,
    handlers: makeQuickHandlers(),
    t: sourceText,
    ...overrides,
  });
  return new Map(actions.map((action) => [action.id, action]));
}

function makeRoleActions(chiefRoles: PaletteChiefRoles | null) {
  return buildThreadActions({
    activeThread: { id: "thread-1", settledAt: null, settledOverride: null },
    activeThreadCwd: "/repo",
    chiefRoles,
    onOpenModelPicker: undefined,
    onToggleSettle: vi.fn(),
    onForkThread: vi.fn(),
    onOpenInEditor: vi.fn(),
    t: sourceText,
  }).filter((action) => action.id.startsWith("action:chief-role-"));
}

describe("paletteQuickActions", () => {
  it("gates thread-dependent and return-point quick actions", () => {
    const idleActions = buildQuickActions({
      hasActiveThread: false,
      hasVisiblePlan: false,
      hasReturnPoint: false,
      compareOpen: false,
      compareCandidateCount: 0,
      globalChief: null,
      projectChief: null,
      hasProjectInView: false,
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
      globalChief: null,
      projectChief: null,
      hasProjectInView: true,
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
      chiefRoles: null,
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
      chiefRoles: null,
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

  it("jumps to each Chief of Staff, naming the target thread and project", () => {
    const handlers = makeQuickHandlers();
    const byId = makeJumpActions({
      globalChief: { threadId: "chief-g", title: "Fleet command", projectTitle: "Atlas" },
      projectChief: { threadId: "chief-p", title: "Repo lead", projectTitle: null },
      handlers,
    });
    const globalJump = byId.get("action:jump-global-chief")!;
    expect(globalJump).toMatchObject({
      label: "Jump to Global Chief of Staff",
      detail: "Fleet command · Atlas",
      besideThreadId: "chief-g",
    });
    expect(globalJump.disabled).not.toBe(true);
    globalJump.run();
    expect(handlers.onJumpToThread).toHaveBeenLastCalledWith("chief-g");

    const projectJump = byId.get("action:jump-project-chief")!;
    expect(projectJump.detail).toBe("Repo lead");
    projectJump.run();
    expect(handlers.onJumpToThread).toHaveBeenLastCalledWith("chief-p");
  });

  it("disables a Chief of Staff jump with the reason it has no target", () => {
    const noHolders = makeJumpActions({});
    expect(noHolders.get("action:jump-global-chief")).toMatchObject({
      disabled: true,
      disabledReason: "No Global Chief of Staff",
    });
    expect(noHolders.get("action:jump-project-chief")).toMatchObject({
      disabled: true,
      disabledReason: "No Project Chief of Staff",
    });
    expect(noHolders.get("action:jump-global-chief")!.besideThreadId).toBeUndefined();
    expect(
      makeJumpActions({ hasProjectInView: false }).get("action:jump-project-chief")!.disabledReason,
    ).toBe("No active project");
  });

  it("offers only the role changes that fit the thread's current role", () => {
    const holders = { project: null, global: null };
    const ids = (current: PaletteChiefRoles["current"]) =>
      makeRoleActions({ current, holders, onSet: vi.fn() }).map((action) => action.label);
    expect(ids(null)).toEqual(["Set as Project Chief of Staff", "Set as Global Chief of Staff"]);
    expect(ids("project")).toEqual(["Set as Global Chief of Staff", "Remove Chief of Staff"]);
    expect(ids("global")).toEqual(["Set as Project Chief of Staff", "Remove Chief of Staff"]);
    expect(makeRoleActions(null)).toEqual([]);
  });

  it("asks for confirmation only when a role change replaces a holder", () => {
    const onSet = vi.fn();
    const [project, global] = makeRoleActions({
      current: null,
      holders: { project: null, global: { id: "chief-g", title: "Fleet command" } },
      onSet,
    });
    expect(project!.confirm).toBeUndefined();
    project!.run();
    expect(onSet).toHaveBeenLastCalledWith("thread-1", "project", null);

    expect(global!.detail).toBe("Replaces Fleet command");
    expect(global!.confirm).toEqual({
      kind: "replace-chief",
      threadId: "thread-1",
      scope: "global",
      holderId: "chief-g",
      holderTitle: "Fleet command",
    });
    global!.run();
    expect(onSet).toHaveBeenLastCalledWith("thread-1", "global", "chief-g");
  });

  it("lists role changes after the matching jumps in a search", () => {
    const roles = makeRoleActions({
      current: null,
      holders: { project: null, global: null },
      onSet: vi.fn(),
    });
    const jumps = [...makeJumpActions({}).values()];
    const found = filterQuickActions(orderSearchedActions([...roles, ...jumps]), "chief of staff");
    expect(found.map((action) => action.id)).toEqual([
      "action:jump-global-chief",
      "action:jump-project-chief",
      "action:chief-role-project",
      "action:chief-role-global",
    ]);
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

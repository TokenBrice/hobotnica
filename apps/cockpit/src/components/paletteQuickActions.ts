import type {
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { Translator } from "../i18n/index.ts";
import { isThreadSettled } from "../state/shellReducer.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import type { QuickActionEntry } from "./paletteModes.ts";

/** A Chief of Staff the palette can jump to. */
export interface PaletteChief {
  readonly threadId: string;
  readonly title: string;
  readonly projectTitle: string | null;
}

/** The roles the active thread may take, or give up, from the palette. */
export interface PaletteChiefRoles {
  readonly current: WireOrchestrationV2ChiefOfStaffScope | null;
  /** Threads that would lose each role to the active one. */
  readonly holders: Readonly<
    Record<
      WireOrchestrationV2ChiefOfStaffScope,
      { readonly id: string; readonly title: string } | null
    >
  >;
  /** `confirmedHolderId` is the holder whose replacement the user has just confirmed. */
  readonly onSet: (
    threadId: string,
    scope: WireOrchestrationV2ChiefOfStaffScope | null,
    confirmedHolderId: string | null,
  ) => void;
}

const CHIEF_ROLE_ACTION_PREFIX = "action:chief-role-";

/** Pane-layout commands owned by the workspace; the palette closes before invoking each one. */
export interface PaletteWorkspaceActions {
  readonly focusMode: boolean;
  readonly toggleFocus: () => void;
  readonly setPaneCount: (count: 2 | 3) => void;
  readonly cyclePane: (direction: 1 | -1) => void;
  readonly openBeside: (threadId: string) => void;
}

interface QuickActionHandlers {
  readonly onNewThread: () => void;
  readonly onAddProject: () => void;
  readonly onOpenSettings: (tab: "general" | "providers" | "keybindings" | "bridge") => void;
  readonly onToggleNav: () => void;
  readonly onToggleFleet: () => void;
  readonly onJumpNeedsYou: () => void;
  readonly onJumpToThread: (threadId: string) => void;
  readonly onOpenLens: (lens: "constellation" | "synapse" | "council" | "triage" | "grid") => void;
  readonly onReturnToInterruptedWork: () => void;
  readonly onDismissReturnPoint: () => void;
  readonly onToggleTasklist: () => void;
  readonly onToggleCompare: () => void;
  readonly onToggleHalfTile: () => void;
  readonly onRefreshProviders: () => void;
}

export function buildQuickActions({
  hasActiveThread,
  hasVisiblePlan,
  hasReturnPoint,
  compareOpen,
  compareCandidateCount,
  globalChief,
  projectChief,
  hasProjectInView,
  handlers,
  t,
}: {
  readonly hasActiveThread: boolean;
  readonly hasVisiblePlan: boolean;
  readonly hasReturnPoint: boolean;
  readonly compareOpen: boolean;
  readonly compareCandidateCount: number;
  readonly globalChief: PaletteChief | null;
  readonly projectChief: PaletteChief | null;
  readonly hasProjectInView: boolean;
  readonly handlers: QuickActionHandlers;
  readonly t: Translator;
}): ReadonlyArray<QuickActionEntry> {
  const canCompare = compareOpen || (hasActiveThread && compareCandidateCount >= 2);
  const chiefTarget = (chief: PaletteChief | null, missingReason: string) =>
    chief === null
      ? { disabled: true, disabledReason: missingReason, run: () => undefined }
      : {
          detail:
            chief.projectTitle === null ? chief.title : `${chief.title} · ${chief.projectTitle}`,
          besideThreadId: chief.threadId,
          run: () => handlers.onJumpToThread(chief.threadId),
        };
  return [
    {
      kind: "action",
      id: "action:new-thread",
      label: t("New thread"),
      sourceLabel: "New thread",
      keywords: "draft create compose start",
      icon: "plus",
      run: handlers.onNewThread,
    },
    {
      kind: "action",
      id: "action:add-project",
      label: t("Add project"),
      sourceLabel: "Add project",
      keywords: "project folder repo clone github workspace",
      icon: "folder-plus",
      run: handlers.onAddProject,
    },
    {
      kind: "action",
      id: "action:open-settings",
      label: t("Open Settings"),
      sourceLabel: "Open Settings",
      keywords: "settings preferences general configuration",
      shortcut: SHORTCUT.settings,
      icon: "settings",
      run: () => handlers.onOpenSettings("general"),
    },
    {
      kind: "action",
      id: "action:toggle-nav",
      label: t("Toggle Navigation Rail"),
      sourceLabel: "Toggle Navigation Rail",
      keywords: "sidebar drawer threads projects zone 1 collapse",
      shortcut: SHORTCUT.threads,
      icon: "layout-panel-left",
      run: handlers.onToggleNav,
    },
    {
      kind: "action",
      id: "action:toggle-fleet",
      label: t("Toggle Fleet Rail"),
      sourceLabel: "Toggle Fleet Rail",
      keywords: "subagents workers zone 3",
      shortcut: SHORTCUT.fleet,
      disabled: !hasActiveThread,
      disabledReason: t("No active thread"),
      icon: "panel-right",
      run: handlers.onToggleFleet,
    },
    {
      kind: "action",
      id: "action:jump-needs-you",
      label: t("Jump to Oldest Needs You"),
      sourceLabel: "Jump to Oldest Needs You",
      keywords: "approval question secret blocked pending",
      shortcut: SHORTCUT.oldest,
      icon: "alert-needs-you",
      run: handlers.onJumpNeedsYou,
    },
    {
      kind: "action",
      id: "action:jump-global-chief",
      label: t("Jump to Global Chief of Staff"),
      sourceLabel: "Jump to Global Chief of Staff",
      keywords: "global cos command",
      icon: "chief",
      ...chiefTarget(globalChief, t("No Global Chief of Staff")),
    },
    {
      kind: "action",
      id: "action:jump-project-chief",
      label: t("Jump to Project Chief of Staff"),
      sourceLabel: "Jump to Project Chief of Staff",
      keywords: "project cos command",
      icon: "chief",
      ...chiefTarget(
        projectChief,
        hasProjectInView ? t("No Project Chief of Staff") : t("No active project"),
      ),
    },
    {
      kind: "action",
      id: "action:attention-inbox",
      label: t("Open Attention Inbox"),
      sourceLabel: "Open Attention Inbox",
      keywords: "approval question secret blocked pending",
      shortcut: SHORTCUT.inbox,
      icon: "alert",
      run: () => handlers.onOpenLens("triage"),
    },
    {
      kind: "action",
      id: "action:attention-return",
      label: t("Return to Interrupted Work"),
      sourceLabel: "Return to Interrupted Work",
      keywords: "attention resume",
      shortcut: SHORTCUT.back,
      icon: "undo",
      disabled: !hasReturnPoint,
      disabledReason: t("No interrupted work"),
      run: handlers.onReturnToInterruptedWork,
    },
    ...(hasReturnPoint
      ? [
          {
            kind: "action" as const,
            id: "action:dismiss-attention-return",
            label: t("Dismiss Return Point"),
            sourceLabel: "Dismiss Return Point",
            keywords: "attention interrupted work",
            icon: "undo" as const,
            run: handlers.onDismissReturnPoint,
          },
        ]
      : []),
    {
      kind: "action",
      id: "action:toggle-tasklist",
      label: t("Toggle Run Control Bar / Tasklist"),
      sourceLabel: "Toggle Run Control Bar / Tasklist",
      keywords: "tasklist task list run bar plan checklist steps",
      shortcut: SHORTCUT.plan,
      disabled: !hasVisiblePlan,
      disabledReason: hasActiveThread ? t("No task list") : t("No active thread"),
      icon: "list-todo",
      run: handlers.onToggleTasklist,
    },
    {
      kind: "action",
      id: "action:toggle-compare",
      label: t("Toggle Council Compare"),
      sourceLabel: "Toggle Council Compare",
      keywords: "compare subagents diff",
      shortcut: SHORTCUT.council,
      disabled: !canCompare,
      disabledReason: hasActiveThread ? t("Needs 2+ agents") : t("No active thread"),
      icon: "cols-two",
      run: handlers.onToggleCompare,
    },
    {
      kind: "action",
      id: "action:toggle-half-tile",
      label: t("Toggle Half-Tile Split"),
      sourceLabel: "Toggle Half-Tile Split",
      keywords: "split orchestrate inspect hyprland layout",
      shortcut: SHORTCUT.halfTile,
      disabled: !hasActiveThread,
      disabledReason: t("No active thread"),
      icon: "split",
      run: handlers.onToggleHalfTile,
    },
    {
      kind: "action",
      id: "action:lens-constellation",
      label: t("Open Constellation (Spatial Mission Control)"),
      sourceLabel: "Open Constellation (Spatial Mission Control)",
      keywords: "constellation overview home spatial missions graph map clusters",
      shortcut: SHORTCUT.constellation,
      icon: "network",
      run: () => handlers.onOpenLens("constellation"),
    },
    {
      kind: "action",
      id: "action:lens-synapse",
      label: t("Open Synapse Workspace"),
      sourceLabel: "Open Synapse Workspace",
      keywords: "synapse thread workspace stream narrative execution",
      shortcut: SHORTCUT.synapse,
      icon: "activity",
      run: () => handlers.onOpenLens("synapse"),
    },
    {
      kind: "action",
      id: "action:lens-council",
      label: t("Open Council Verdict Matrix"),
      sourceLabel: "Open Council Verdict Matrix",
      keywords: "council matrix verdict synthesis compare arena",
      shortcut: SHORTCUT.council,
      icon: "cols-two",
      run: () => handlers.onOpenLens("council"),
    },
    {
      kind: "action",
      id: "action:lens-triage",
      label: t("Open Attention Triage & Secret Vault"),
      sourceLabel: "Open Attention Triage & Secret Vault",
      keywords: "triage inbox approvals secrets questions blast radius",
      shortcut: SHORTCUT.triage,
      icon: "bell",
      run: () => handlers.onOpenLens("triage"),
    },
    {
      kind: "action",
      id: "action:lens-grid",
      label: t("Open Neural Grid (Providers, Failover & Rosters)"),
      sourceLabel: "Open Neural Grid (Providers, Failover & Rosters)",
      keywords: "neural grid providers quota failover rosters hobotnica.json runtime",
      shortcut: SHORTCUT.grid,
      icon: "cpu",
      run: () => handlers.onOpenLens("grid"),
    },
    {
      kind: "action",
      id: "action:configure-providers",
      label: t("Configure Providers"),
      sourceLabel: "Configure Providers",
      keywords: "providers auth codex claude antigravity gemini glm login models",
      icon: "server",
      run: () => handlers.onOpenSettings("providers"),
    },
    {
      kind: "action",
      id: "action:keyboard-shortcuts",
      label: t("Keyboard Shortcuts"),
      sourceLabel: "Keyboard Shortcuts",
      keywords: "keybindings hotkeys shortcuts azerty keys",
      icon: "keyboard",
      run: () => handlers.onOpenSettings("keybindings"),
    },
    {
      kind: "action",
      id: "action:claudeville-bridge",
      label: t("ClaudeVille Bridge"),
      sourceLabel: "ClaudeVille Bridge",
      keywords: "claudeville hyprland bridge telemetry focus",
      icon: "radio",
      run: () => handlers.onOpenSettings("bridge"),
    },
    {
      kind: "action",
      id: "action:refresh-providers",
      label: t("Refresh Providers"),
      sourceLabel: "Refresh Providers",
      keywords: "models health quota reload status",
      icon: "refresh",
      run: handlers.onRefreshProviders,
    },
  ];
}

function buildChiefRoleActions(
  threadId: string,
  { current, holders, onSet }: PaletteChiefRoles,
  t: Translator,
): ReadonlyArray<QuickActionEntry> {
  const setAction = (scope: WireOrchestrationV2ChiefOfStaffScope): QuickActionEntry => {
    const holder = holders[scope];
    return {
      kind: "action",
      id: `${CHIEF_ROLE_ACTION_PREFIX}${scope}`,
      label:
        scope === "global" ? t("Set as Global Chief of Staff") : t("Set as Project Chief of Staff"),
      sourceLabel:
        scope === "global" ? "Set as Global Chief of Staff" : "Set as Project Chief of Staff",
      keywords: "cos role assign",
      icon: "chief",
      ...(holder === null
        ? {}
        : {
            detail: t("Replaces {title}", { title: holder.title }),
            confirm: {
              kind: "replace-chief",
              threadId,
              scope,
              holderId: holder.id,
              holderTitle: holder.title,
            },
          }),
      run: () => onSet(threadId, scope, holder?.id ?? null),
    };
  };
  return [
    ...(current === "project" ? [] : [setAction("project")]),
    ...(current === "global" ? [] : [setAction("global")]),
    ...(current === null
      ? []
      : [
          {
            kind: "action" as const,
            id: `${CHIEF_ROLE_ACTION_PREFIX}remove`,
            label: t("Remove Chief of Staff"),
            sourceLabel: "Remove Chief of Staff",
            keywords: "cos role unset clear",
            icon: "chief" as const,
            run: () => onSet(threadId, null, null),
          },
        ]),
  ];
}

/** Role changes come last in a search, so a jump to the same role is highlighted first. */
export function orderSearchedActions(
  actions: ReadonlyArray<QuickActionEntry>,
): ReadonlyArray<QuickActionEntry> {
  const isRoleChange = (action: QuickActionEntry) => action.id.startsWith(CHIEF_ROLE_ACTION_PREFIX);
  return [
    ...actions.filter((action) => !isRoleChange(action)),
    ...actions.filter((action) => isRoleChange(action)),
  ];
}

export function buildThreadActions({
  activeThread,
  activeThreadCwd,
  chiefRoles,
  onOpenModelPicker,
  onToggleSettle,
  onForkThread,
  onOpenInEditor,
  t,
}: {
  readonly activeThread: Pick<
    WireOrchestrationV2ThreadShell,
    "id" | "settledAt" | "settledOverride"
  > | null;
  readonly activeThreadCwd: string | null;
  /** Null when the active thread cannot hold a Chief of Staff role. */
  readonly chiefRoles: PaletteChiefRoles | null;
  readonly onOpenModelPicker: (() => void) | undefined;
  readonly onToggleSettle: (threadId: string, settled: boolean) => void;
  readonly onForkThread: (threadId: string) => void;
  readonly onOpenInEditor: (cwd: string) => void;
  readonly t: Translator;
}): ReadonlyArray<QuickActionEntry> {
  const composerActions: Array<QuickActionEntry> = onOpenModelPicker
    ? [
        {
          kind: "action",
          id: "action:switch-model",
          label: t("Switch model"),
          sourceLabel: "Switch model",
          keywords: "model provider picker effort runtime",
          shortcut: SHORTCUT.model,
          icon: "cpu",
          run: onOpenModelPicker,
        },
      ]
    : [];
  if (!activeThread) return composerActions;
  const threadId = activeThread.id;
  const settled = isThreadSettled(activeThread);
  return [
    ...composerActions,
    {
      kind: "action",
      id: "action:toggle-settle",
      label: settled ? t("Move thread to active") : t("Settle thread"),
      sourceLabel: settled ? "Move thread to active" : "Settle thread",
      keywords: "settle archive done unsettle restore active",
      icon: settled ? "archive-restore" : "archive",
      run: () => onToggleSettle(threadId, settled),
    },
    {
      kind: "action",
      id: "action:fork-thread",
      label: t("Fork thread"),
      sourceLabel: "Fork thread",
      keywords: "fork branch copy duplicate",
      icon: "git-fork",
      run: () => onForkThread(threadId),
    },
    {
      kind: "action",
      id: "action:open-in-editor",
      label: t("Open in editor"),
      sourceLabel: "Open in editor",
      keywords: "editor vscode cursor zed workspace worktree code",
      disabled: activeThreadCwd === null,
      disabledReason: t("No workspace"),
      icon: "external-link",
      run: () => {
        if (!activeThreadCwd) return;
        onOpenInEditor(activeThreadCwd);
      },
    },
    ...(chiefRoles === null ? [] : buildChiefRoleActions(threadId, chiefRoles, t)),
  ];
}

export function buildWorkspaceActionEntries({
  workspaceActions,
  hasActiveThread,
  close,
  t,
}: {
  readonly workspaceActions: PaletteWorkspaceActions | undefined;
  readonly hasActiveThread: boolean;
  readonly close: () => void;
  readonly t: Translator;
}): ReadonlyArray<QuickActionEntry> {
  if (workspaceActions === undefined) return [];
  const thenClose = (run: () => void) => () => {
    close();
    run();
  };
  const { focusMode, toggleFocus, setPaneCount, cyclePane } = workspaceActions;
  return [
    focusMode
      ? {
          kind: "action",
          id: "action:exit-focus",
          shortcut: SHORTCUT.focus,
          label: t("Exit Focus"),
          sourceLabel: "Exit Focus",
          keywords: "focus restore panes layout unfocus leave zen",
          icon: "minimize",
          run: thenClose(toggleFocus),
        }
      : {
          kind: "action",
          id: "action:focus-chat",
          shortcut: SHORTCUT.focus,
          label: t("Focus current chat"),
          sourceLabel: "Focus current chat",
          keywords: "focus isolate single pane zen reading",
          disabled: !hasActiveThread,
          disabledReason: t("No thread"),
          icon: "maximize",
          run: thenClose(toggleFocus),
        },
    {
      kind: "action",
      id: "action:panes-two",
      label: t("Show two panes"),
      sourceLabel: "Show two panes",
      keywords: "split side by side layout columns 2 panes workspace",
      icon: "cols-two",
      run: thenClose(() => setPaneCount(2)),
    },
    {
      kind: "action",
      id: "action:panes-three",
      label: t("Show three panes"),
      sourceLabel: "Show three panes",
      keywords: "split side by side layout columns 3 panes workspace",
      icon: "cols-three",
      run: thenClose(() => setPaneCount(3)),
    },
    {
      kind: "action",
      id: "action:pane-next",
      label: t("Next pane"),
      sourceLabel: "Next pane",
      keywords: "cycle pane switch right activate workspace",
      icon: "arrow-right",
      run: thenClose(() => cyclePane(1)),
    },
    {
      kind: "action",
      id: "action:pane-previous",
      label: t("Previous pane"),
      sourceLabel: "Previous pane",
      keywords: "cycle pane switch left activate workspace",
      icon: "arrow-left",
      run: thenClose(() => cyclePane(-1)),
    },
  ];
}

export function filterQuickActions(
  actions: ReadonlyArray<QuickActionEntry>,
  trimmedQuery: string,
): ReadonlyArray<QuickActionEntry> {
  const lower = trimmedQuery.toLowerCase();
  return actions.filter(
    (action) =>
      action.label.toLowerCase().includes(lower) ||
      action.sourceLabel.toLowerCase().includes(lower) ||
      action.keywords.toLowerCase().includes(lower) ||
      (action.shortcut?.toLowerCase().includes(lower) ?? false),
  );
}

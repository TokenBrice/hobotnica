import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Activity,
  Bell,
  Undo2,
  Archive,
  ArchiveRestore,
  Columns2,
  Command,
  Cpu,
  ExternalLink,
  FolderPlus,
  GitFork,
  Keyboard,
  LayoutPanelLeft,
  ListTodo,
  Network,
  PanelRight,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  SplitSquareHorizontal,
} from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { newClientId, resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useThreadSearch } from "./useThreadSearch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveCompareCandidateKeys, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { isListedOrchestratorThread, isThreadSettled } from "../state/shellReducer.ts";
import { selectVisibleStickyTodoPlan } from "../state/threadSync.ts";
import {
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  SYNAPSE_STAGE_WITH_NAV_MIN_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
} from "../state/workspaceLayout.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";

const SEARCH_DEBOUNCE_MS = 150;
const EMPTY_QUERY_PRIMARY_ACTION_COUNT = 6;
const EMPTY_SUBAGENTS: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_PINNED_KEYS: ReadonlyArray<string> = [];
const ICON_CLASS = "h-3.5 w-3.5 text-[var(--ink-secondary)]";

export interface CommandPaletteProps {
  readonly onStartDraft: (projectId?: string | null) => void;
  readonly onOpenModelPicker?: (() => void) | undefined;
}

interface QuickActionEntry {
  readonly kind: "action";
  readonly id: string;
  readonly label: string;
  readonly keywords: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly icon: ReactNode;
  readonly run: () => void;
}

interface ThreadResultEntry {
  readonly kind: "thread";
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly projectTitle: string | null;
  readonly settled: boolean;
  readonly branch: string | null;
  readonly snippet: string | null;
}

type PaletteEntry = QuickActionEntry | ThreadResultEntry;

interface PaletteSection {
  readonly label: string;
  readonly entries: ReadonlyArray<PaletteEntry>;
  readonly offset: number;
}

function isEntryDisabled(entry: PaletteEntry): boolean {
  return entry.kind === "action" && entry.disabled === true;
}

function findFirstEnabledIndex(entries: ReadonlyArray<PaletteEntry>): number {
  const index = entries.findIndex((entry) => !isEntryDisabled(entry));
  return index === -1 ? 0 : index;
}

export function CommandPalette({ onStartDraft, onOpenModelPicker }: CommandPaletteProps) {
  const shell = useCockpitStore((state) => state.shell);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjection = useCockpitStore((state) => state.activeThread.projection);
  const activeShellThread = useCockpitStore((state) =>
    state.activeThreadId ? (state.shell.threadsById[state.activeThreadId] ?? null) : null,
  );
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const compareOpen = useCockpitStore((state) => state.compareOpen);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagents = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.threadSubagentsByThreadId[state.activeThreadId]?.entries ?? EMPTY_SUBAGENTS)
      : EMPTY_SUBAGENTS,
  );
  const pinnedCompareKeys = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.pinnedCompareKeysByThreadId[state.activeThreadId] ?? EMPTY_PINNED_KEYS)
      : EMPTY_PINNED_KEYS,
  );
  const dismissedPlanKey = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.dismissedCompletedPlanKeyByThreadId[state.activeThreadId] ?? null)
      : null,
  );
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setHalfTileMode = useCockpitStore((state) => state.setHalfTileMode);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const hasReturnPoint = useCockpitStore((state) => state.attentionReturnPoint !== null);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const {
    data: activeRemoteData,
    loading: searching,
    error: activeRemoteError,
    continueSearch,
  } = useThreadSearch(query.trim(), SEARCH_DEBOUNCE_MS);

  const listboxId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useRestoreFocus(true, inputRef);

  const hasActiveThread = activeThreadId !== null;
  const hasVisiblePlan = useMemo(
    () =>
      hasActiveThread && selectVisibleStickyTodoPlan(activeProjection, dismissedPlanKey) !== null,
    [activeProjection, dismissedPlanKey, hasActiveThread],
  );
  const compareCandidateCount = useMemo(() => {
    if (!activeThreadId) return 0;
    const agents = selectFleetAgentsForThread({
      threadId: activeThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: threadSubagents,
      projection: activeProjection,
    });
    return resolveCompareCandidateKeys(agents, pinnedCompareKeys).length;
  }, [
    activeProjection,
    activeThreadId,
    pinnedCompareKeys,
    subagentTelemetryByKey,
    threadSubagents,
  ]);

  const quickActions = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    const close = () => setCommandPaletteOpen(false);
    const canCompare = compareOpen || (hasActiveThread && compareCandidateCount >= 2);
    return [
      {
        kind: "action",
        id: "action:new-thread",
        label: "New thread",
        keywords: "draft create compose start",
        icon: <Plus className={ICON_CLASS} />,
        run: () => {
          const scopeProjectId = useCockpitStore.getState().selectedProjectFilterId;
          close();
          onStartDraft(scopeProjectId);
        },
      },
      {
        kind: "action",
        id: "action:add-project",
        label: "Add project",
        keywords: "project folder repo clone github workspace",
        icon: <FolderPlus className={ICON_CLASS} />,
        run: () => {
          close();
          openAddProjectModal();
        },
      },
      {
        kind: "action",
        id: "action:open-settings",
        label: "Open Settings",
        keywords: "settings preferences general configuration",
        shortcut: "Ctrl+,",
        icon: <Settings className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("general");
        },
      },
      {
        kind: "action",
        id: "action:toggle-nav",
        label: "Toggle Navigation Rail",
        keywords: "sidebar drawer threads projects zone 1 collapse",
        shortcut: "Ctrl+B",
        icon: <LayoutPanelLeft className={ICON_CLASS} />,
        run: () => {
          const state = useCockpitStore.getState();
          if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
            if (state.activeLens !== "synapse") {
              state.setActiveLens("synapse");
              if (state.uiPrefs.sidebarCollapsed) state.setSidebarCollapsed(false);
            } else {
              if (state.uiPrefs.sidebarCollapsed && state.navOverlayOpen) {
                state.setNavOverlayOpen(false);
              }
              state.toggleSidebarCollapsed();
            }
          } else {
            state.setNavOverlayOpen(!state.navOverlayOpen);
          }
          close();
        },
      },
      {
        kind: "action",
        id: "action:toggle-fleet",
        label: "Toggle Fleet Rail",
        keywords: "subagents workers zone 3",
        shortcut: "Alt+3",
        disabled: !hasActiveThread,
        disabledReason: "No active thread",
        icon: <PanelRight className={ICON_CLASS} />,
        run: () => {
          const state = useCockpitStore.getState();
          if (state.activeThreadId) {
            const width = readViewportWidth();
            const agents = selectFleetAgentsForThread({
              threadId: state.activeThreadId,
              telemetryByKey: subagentTelemetryByKey,
              summaries: threadSubagents,
              projection: activeProjection,
            });
            const visible = resolveEffectiveFleetOpen(
              width,
              agents.length,
              state.fleetOpenByThreadId[state.activeThreadId],
            );
            const showNavInline =
              width >= SIDEBAR_OVERLAY_BREAKPOINT_PX && !state.uiPrefs.sidebarCollapsed;
            const inlineStageCapable =
              width > RIGHT_PANEL_OVERLAY_BREAKPOINT_PX &&
              (!showNavInline || width >= SYNAPSE_STAGE_WITH_NAV_MIN_PX);
            const inspectorOverlayVisible =
              !inlineStageCapable &&
              state.inspectedChild.target !== null &&
              (width > RIGHT_PANEL_OVERLAY_BREAKPOINT_PX || state.halfTileMode === "inspect");
            if (state.activeLens !== "synapse") {
              state.setActiveLens("synapse");
              setFleetRailOpen(state.activeThreadId, true);
            } else if (inlineStageCapable && (visible || state.inspectedChild.target !== null)) {
              setFleetRailOpen(state.activeThreadId, false);
              inspectSubagent(null);
            } else if (inspectorOverlayVisible) {
              inspectSubagent(null);
              if (state.halfTileMode === "inspect") {
                setHalfTileMode("orchestrate");
              }
              setFleetRailOpen(state.activeThreadId, true);
            } else {
              setFleetRailOpen(state.activeThreadId, !visible);
            }
          }
          close();
        },
      },
      {
        kind: "action",
        id: "action:jump-needs-you",
        label: "Jump to Oldest Needs You",
        keywords: "approval question secret blocked pending",
        shortcut: "Alt+U",
        icon: <AlertTriangle className="h-3.5 w-3.5 text-[var(--status-needs-you)]" />,
        run: () => {
          close();
          void import("./AttentionInboxModal.tsx")
            .then(({ jumpToOldestAttention }) => jumpToOldestAttention())
            .catch(() => useCockpitStore.getState().setLastError("Could not open Needs You."));
        },
      },
      {
        kind: "action",
        id: "action:attention-inbox",
        label: "Open Attention Inbox",
        keywords: "approval question secret blocked pending",
        shortcut: "Alt+I",
        icon: <AlertTriangle className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setAttentionInboxOpen(true);
        },
      },
      {
        kind: "action",
        id: "action:attention-return",
        label: "Return to Interrupted Work",
        keywords: "attention resume",
        shortcut: "Alt+R",
        icon: <Undo2 className={ICON_CLASS} />,
        disabled: !hasReturnPoint,
        disabledReason: "No interrupted work",
        run: () => {
          close();
          useCockpitStore.getState().returnToInterruptedWork();
        },
      },
      ...(hasReturnPoint
        ? [
            {
              kind: "action" as const,
              id: "action:dismiss-attention-return",
              label: "Dismiss Return Point",
              keywords: "attention interrupted work",
              icon: <Undo2 className={ICON_CLASS} />,
              run: () => {
                close();
                useCockpitStore.getState().dismissAttentionReturnPoint();
              },
            },
          ]
        : []),
      {
        kind: "action",
        id: "action:toggle-tasklist",
        label: "Toggle Run Control Bar / Tasklist",
        keywords: "tasklist task list run bar plan checklist steps",
        shortcut: "Alt+T",
        disabled: !hasVisiblePlan,
        disabledReason: hasActiveThread ? "No task list" : "No active thread",
        icon: <ListTodo className={ICON_CLASS} />,
        run: () => {
          const threadId = useCockpitStore.getState().activeThreadId;
          close();
          if (threadId) useCockpitStore.getState().toggleRunControlBar(threadId);
        },
      },
      {
        kind: "action",
        id: "action:toggle-compare",
        label: "Toggle Council Compare",
        keywords: "compare subagents diff",
        shortcut: "Alt+C",
        disabled: !canCompare,
        disabledReason: hasActiveThread ? "Needs 2+ agents" : "No active thread",
        icon: <Columns2 className={ICON_CLASS} />,
        run: () => {
          const state = useCockpitStore.getState();
          if (state.activeThreadId) {
            if (state.compareOpen) {
              setCompareOpen(false);
            } else {
              const agents = selectFleetAgentsForThread({
                threadId: state.activeThreadId,
                telemetryByKey: subagentTelemetryByKey,
                summaries: threadSubagents,
                projection: activeProjection,
              });
              const pinnedKeys = state.pinnedCompareKeysByThreadId[state.activeThreadId] ?? [];
              if (resolveCompareCandidateKeys(agents, pinnedKeys).length >= 2) {
                setCompareOpen(true);
              }
            }
          }
          close();
        },
      },
      {
        kind: "action",
        id: "action:toggle-half-tile",
        label: "Toggle Half-Tile Split",
        keywords: "split orchestrate inspect hyprland layout",
        shortcut: "Alt+]",
        disabled: !hasActiveThread,
        disabledReason: "No active thread",
        icon: <SplitSquareHorizontal className={ICON_CLASS} />,
        run: () => {
          const state = useCockpitStore.getState();
          const nextMode = state.halfTileMode === "inspect" ? "orchestrate" : "inspect";
          if (
            nextMode === "inspect" &&
            state.inspectedChild.target === null &&
            state.activeThreadId
          ) {
            const agents = selectFleetAgentsForThread({
              threadId: state.activeThreadId,
              telemetryByKey: subagentTelemetryByKey,
              summaries: threadSubagents,
              projection: activeProjection,
            });
            const chosen = agents.find((a) => a.isActive) ?? agents[0];
            if (chosen) {
              inspectSubagent({
                key: chosen.key,
                owningThreadId: state.activeThreadId,
                subagentId: chosen.subagentId,
                childThreadId: chosen.childThreadId,
                origin: chosen.origin,
              });
            }
          }
          setHalfTileMode(nextMode);
          close();
        },
      },
      {
        kind: "action",
        id: "action:lens-constellation",
        label: "Open Constellation (Spatial Mission Control)",
        keywords: "constellation overview home spatial missions graph map clusters",
        shortcut: "Alt+Shift+1",
        icon: <Network className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("constellation");
        },
      },
      {
        kind: "action",
        id: "action:lens-synapse",
        label: "Open Synapse Workspace",
        keywords: "synapse thread workspace stream narrative execution",
        shortcut: "Alt+Shift+2",
        icon: <Activity className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("synapse");
        },
      },
      {
        kind: "action",
        id: "action:lens-council",
        label: "Open Council Verdict Matrix",
        keywords: "council matrix verdict synthesis compare arena",
        shortcut: "Alt+Shift+3",
        icon: <Columns2 className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("council");
        },
      },
      {
        kind: "action",
        id: "action:lens-triage",
        label: "Open Attention Triage & Secret Vault",
        keywords: "triage inbox approvals secrets questions blast radius",
        shortcut: "Alt+Shift+4",
        icon: <Bell className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("triage");
        },
      },
      {
        kind: "action",
        id: "action:lens-grid",
        label: "Open Neural Grid (Providers, Failover & Rosters)",
        keywords: "neural grid providers quota failover rosters hobotnica.json runtime",
        shortcut: "Alt+Shift+5",
        icon: <Cpu className={ICON_CLASS} />,
        run: () => {
          close();
          useCockpitStore.getState().setActiveLens("grid");
        },
      },
      {
        kind: "action",
        id: "action:configure-providers",
        label: "Configure Providers",
        keywords: "providers auth codex claude antigravity gemini glm login models",
        icon: <Server className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("providers");
        },
      },
      {
        kind: "action",
        id: "action:keyboard-shortcuts",
        label: "Keyboard Shortcuts",
        keywords: "keybindings hotkeys shortcuts azerty keys",
        icon: <Keyboard className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("keybindings");
        },
      },
      {
        kind: "action",
        id: "action:claudeville-bridge",
        label: "ClaudeVille Bridge",
        keywords: "claudeville hyprland bridge telemetry focus",
        icon: <Radio className={ICON_CLASS} />,
        run: () => {
          close();
          openSettingsModal("bridge");
        },
      },
      {
        kind: "action",
        id: "action:refresh-providers",
        label: "Refresh Providers",
        keywords: "models health quota reload status",
        icon: <RefreshCw className={ICON_CLASS} />,
        run: () => {
          close();
          void refreshProviders({ fresh: true, refreshModels: true }).catch(() => undefined);
        },
      },
    ];
  }, [
    activeProjection,
    compareCandidateCount,
    compareOpen,
    hasActiveThread,
    hasVisiblePlan,
    inspectSubagent,
    onStartDraft,
    openAddProjectModal,
    openSettingsModal,
    refreshProviders,
    hasReturnPoint,
    setCommandPaletteOpen,
    setCompareOpen,
    setFleetRailOpen,
    setHalfTileMode,
    subagentTelemetryByKey,
    threadSubagents,
  ]);

  const activeThread = activeProjection?.thread ?? activeShellThread;
  const activeThreadCwd = activeThread
    ? (activeThread.worktreePath ??
      shell.projectsById[activeThread.projectId]?.workspaceRoot ??
      null)
    : null;

  const threadActions = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    const close = () => setCommandPaletteOpen(false);
    const composerActions: Array<QuickActionEntry> = onOpenModelPicker
      ? [
          {
            kind: "action",
            id: "action:switch-model",
            label: "Switch model",
            keywords: "model provider picker effort runtime",
            shortcut: "Alt+M",
            icon: <Cpu className={ICON_CLASS} />,
            run: () => {
              close();
              onOpenModelPicker();
            },
          },
        ]
      : [];
    if (!activeThread) return composerActions;
    const threadId = activeThread.id;
    const settled = isThreadSettled(activeThread);
    const actions: Array<QuickActionEntry> = [
      ...composerActions,
      {
        kind: "action",
        id: "action:toggle-settle",
        label: settled ? "Move thread to active" : "Settle thread",
        keywords: "settle archive done unsettle restore active",
        icon: settled ? (
          <ArchiveRestore className={ICON_CLASS} />
        ) : (
          <Archive className={ICON_CLASS} />
        ),
        run: () => {
          close();
          void dispatchCommand(
            settled
              ? { type: "thread.unsettle", commandId: newClientId("cmd"), threadId, reason: "user" }
              : { type: "thread.settle", commandId: newClientId("cmd"), threadId },
          ).catch(() => undefined);
        },
      },
    ];
    actions.push(
      {
        kind: "action",
        id: "action:fork-thread",
        label: "Fork thread",
        keywords: "fork branch copy duplicate",
        icon: <GitFork className={ICON_CLASS} />,
        run: () => {
          close();
          const targetThreadId = newClientId("thread");
          void dispatchCommand({
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: newClientId("cmd"),
            sourceThreadId: threadId,
            targetThreadId,
            sourcePoint: { type: "latest_stable" },
          })
            .then(() => selectThread(targetThreadId))
            .catch(() => undefined);
        },
      },
      {
        kind: "action",
        id: "action:open-in-editor",
        label: "Open in editor",
        keywords: "editor vscode cursor zed workspace worktree code",
        disabled: activeThreadCwd === null,
        disabledReason: "No workspace",
        icon: <ExternalLink className={ICON_CLASS} />,
        run: () => {
          close();
          if (!activeThreadCwd) return;
          const editor = resolvePreferredEditor(availableEditors);
          void openInEditor({ editor, cwd: activeThreadCwd }).catch(() => undefined);
        },
      },
    );
    return actions;
  }, [
    activeThread,
    activeThreadCwd,
    availableEditors,
    dispatchCommand,
    onOpenModelPicker,
    openInEditor,
    selectThread,
    setCommandPaletteOpen,
  ]);

  const trimmedQuery = query.trim();
  const isEmptyQuery = trimmedQuery.length === 0;

  const filteredActions = useMemo(() => {
    const lower = trimmedQuery.toLowerCase();
    const matches = (action: QuickActionEntry) =>
      action.label.toLowerCase().includes(lower) ||
      action.keywords.toLowerCase().includes(lower) ||
      (action.shortcut?.toLowerCase().includes(lower) ?? false);
    return [...threadActions, ...quickActions].filter(matches);
  }, [quickActions, threadActions, trimmedQuery]);

  const threadResults = useMemo<ReadonlyArray<ThreadResultEntry>>(() => {
    const trimmed = trimmedQuery.toLowerCase();
    const byThreadId = new Map<string, ThreadResultEntry>();

    const addLocalThread = (thread: WireOrchestrationV2ThreadShell, snippet: string | null) => {
      if (!isListedOrchestratorThread(thread)) return;
      const project = shell.projectsById[thread.projectId] ?? null;
      byThreadId.set(thread.id, {
        kind: "thread",
        id: `thread:${thread.id}`,
        threadId: thread.id,
        title: thread.title || "Untitled thread",
        project,
        projectTitle: project?.title ?? null,
        settled: isThreadSettled(thread),
        branch: thread.branch,
        snippet,
      });
    };

    const localThreads = Object.values(shell.threadsById)
      .filter(isListedOrchestratorThread)
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    for (const thread of localThreads) {
      const projectTitle = shell.projectsById[thread.projectId]?.title ?? "";
      const matches =
        trimmed.length === 0 ||
        thread.title.toLowerCase().includes(trimmed) ||
        (thread.branch ?? "").toLowerCase().includes(trimmed) ||
        projectTitle.toLowerCase().includes(trimmed);
      if (matches) {
        addLocalThread(thread, null);
      }
      if (trimmed.length === 0 && byThreadId.size >= 8) break;
    }

    if (activeRemoteData !== null) {
      const remoteThreadsById = new Map<string, WireOrchestrationV2ThreadShell>();
      for (const remoteThread of activeRemoteData.threads ?? []) {
        remoteThreadsById.set(remoteThread.id, remoteThread);
      }

      for (const match of activeRemoteData.matches) {
        const knownThread =
          remoteThreadsById.get(match.threadId) ?? shell.threadsById[match.threadId] ?? null;
        if (knownThread && !isListedOrchestratorThread(knownThread)) continue;
        const existing = byThreadId.get(match.threadId);
        const project = shell.projectsById[knownThread?.projectId ?? match.projectId] ?? null;
        byThreadId.set(match.threadId, {
          kind: "thread",
          id: `thread:${match.threadId}`,
          threadId: match.threadId,
          title: existing?.title ?? knownThread?.title ?? match.threadId,
          project: existing?.project ?? project,
          projectTitle: existing?.projectTitle ?? project?.title ?? null,
          settled: existing?.settled ?? (knownThread ? isThreadSettled(knownThread) : true),
          branch: existing?.branch ?? knownThread?.branch ?? null,
          snippet: match.snippet || existing?.snippet || null,
        });
      }

      for (const remoteThread of activeRemoteData.threads ?? []) {
        if (!byThreadId.has(remoteThread.id)) {
          addLocalThread(remoteThread, null);
        }
      }
    }

    return [...byThreadId.values()];
  }, [activeRemoteData, shell.projectsById, shell.threadsById, trimmedQuery]);

  const sections = useMemo<ReadonlyArray<PaletteSection>>(() => {
    const groups: ReadonlyArray<Omit<PaletteSection, "offset">> = isEmptyQuery
      ? [
          {
            label: "Quick Actions",
            entries: quickActions.slice(0, EMPTY_QUERY_PRIMARY_ACTION_COUNT),
          },
          { label: activeThread ? "This Thread" : "Draft", entries: threadActions },
          { label: "Recent Threads", entries: threadResults },
          { label: "More Actions", entries: quickActions.slice(EMPTY_QUERY_PRIMARY_ACTION_COUNT) },
        ]
      : [
          { label: "Actions", entries: filteredActions },
          { label: "Threads", entries: threadResults },
        ];
    let offset = 0;
    return groups
      .filter((group) => group.entries.length > 0)
      .map((group) => {
        const section = { ...group, offset };
        offset += group.entries.length;
        return section;
      });
  }, [activeThread, filteredActions, isEmptyQuery, quickActions, threadActions, threadResults]);

  const allEntries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);

  const firstEnabledIndex = useMemo(() => findFirstEnabledIndex(allEntries), [allEntries]);

  const clampedIndex = useMemo(() => {
    if (allEntries.length === 0) return 0;
    const bounded = Math.min(selectedIndex, allEntries.length - 1);
    if (!isEntryDisabled(allEntries[bounded]!)) {
      return bounded;
    }
    return firstEnabledIndex;
  }, [allEntries, firstEnabledIndex, selectedIndex]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps keyboard-highlighted palette option scrolled into view inside overflow listbox
  useEffect(() => {
    const activeEl = optionRefs.current[clampedIndex];
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex]);

  const executeEntry = (entry: PaletteEntry | undefined) => {
    if (!entry || isEntryDisabled(entry)) return;
    if (entry.kind === "action") {
      entry.run();
      return;
    }
    selectThread(entry.threadId);
    setCommandPaletteOpen(false);
  };

  const moveSelection = (delta: 1 | -1) => {
    if (allEntries.length === 0) return;
    setSelectedIndex((prev) => {
      const bounded = Math.min(prev, allEntries.length - 1);
      const start = isEntryDisabled(allEntries[bounded]!) ? firstEnabledIndex : bounded;
      for (let step = 1; step <= allEntries.length; step += 1) {
        const candidate = (start + delta * step + allEntries.length) % allEntries.length;
        if (!isEntryDisabled(allEntries[candidate]!)) {
          return candidate;
        }
      }
      return start;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      handleModalFocusTrap(event, dialogRef.current);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setCommandPaletteOpen(false);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      executeEntry(allEntries[clampedIndex]);
    }
  };

  const renderActionRow = (action: QuickActionEntry, flatIndex: number) => {
    const isActive = flatIndex === clampedIndex && !action.disabled;
    return (
      <button
        key={action.id}
        id={`${listboxId}-${flatIndex}`}
        ref={(el) => {
          optionRefs.current[flatIndex] = el;
        }}
        type="button"
        tabIndex={-1}
        role="option"
        aria-selected={isActive}
        aria-disabled={action.disabled || undefined}
        disabled={action.disabled}
        onMouseEnter={() => {
          if (!action.disabled) setSelectedIndex(flatIndex);
        }}
        onClick={() => executeEntry(action)}
        className={`flex w-full items-center justify-between gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs transition-colors ${
          action.disabled
            ? "cursor-not-allowed text-[var(--ink-muted)] opacity-55"
            : isActive
              ? "cursor-pointer bg-[var(--surface-active)] text-[var(--ink-primary)]"
              : "cursor-pointer text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {action.icon}
          <span className="truncate font-medium">{action.label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {action.disabled && action.disabledReason ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)]">
              {action.disabledReason}
            </span>
          ) : null}
          {action.shortcut ? <kbd className="cockpit-kbd shrink-0">{action.shortcut}</kbd> : null}
        </span>
      </button>
    );
  };

  const renderThreadRow = (entry: ThreadResultEntry, flatIndex: number) => {
    const isActive = flatIndex === clampedIndex;
    const isCurrent = entry.threadId === activeThreadId;
    const badgeClass = isActive
      ? "bg-[var(--surface-kbd)] text-[var(--ink-secondary)]"
      : "bg-[var(--surface-chip)] text-[var(--ink-secondary)]";
    return (
      <button
        key={entry.id}
        id={`${listboxId}-${flatIndex}`}
        ref={(el) => {
          optionRefs.current[flatIndex] = el;
        }}
        type="button"
        tabIndex={-1}
        role="option"
        aria-selected={isActive}
        onMouseEnter={() => setSelectedIndex(flatIndex)}
        onClick={() => executeEntry(entry)}
        className={`flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors ${
          isActive
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="flex min-w-0 items-center gap-2">
            <ProjectFavicon
              project={entry.project}
              title={entry.projectTitle ?? "Scratch"}
              size="xs"
            />
            <span className="truncate font-medium text-[var(--ink-primary)]">{entry.title}</span>
            {isCurrent ? (
              <span
                className={`shrink-0 rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium ${badgeClass}`}
              >
                current
              </span>
            ) : null}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-2xs">
            {entry.projectTitle ? (
              <span
                className={`max-w-[120px] truncate rounded-[var(--radius-chip)] px-1.5 py-0.5 ${badgeClass}`}
              >
                {entry.projectTitle}
              </span>
            ) : null}
            <span className={`rounded-[var(--radius-chip)] px-1.5 py-0.5 ${badgeClass}`}>
              {entry.settled ? "settled" : "active"}
            </span>
          </span>
        </div>
        {entry.snippet ? (
          <p className="truncate pl-5.5 text-2xs text-[var(--ink-muted)]">{entry.snippet}</p>
        ) : entry.branch ? (
          <p className="truncate pl-5.5 font-mono text-2xs text-[var(--ink-muted)]">
            {entry.branch}
          </p>
        ) : null}
      </button>
    );
  };

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-start justify-center bg-[var(--surface-scrim)] px-4 pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          setCommandPaletteOpen(false);
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-xl overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)]"
      >
        <div className="flex items-center gap-2 border-b border-[var(--hairline-subtle)] px-3.5 py-2.5 transition-colors focus-within:border-[var(--ring-focus)]">
          <Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              const nextValue = event.target.value;
              setQuery(nextValue);
              setSelectedIndex(0);
            }}
            placeholder="Type a command or search threads..."
            aria-label="Search commands and threads"
            role="combobox"
            aria-expanded={allEntries.length > 0}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              allEntries.length > 0 ? `${listboxId}-${clampedIndex}` : undefined
            }
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {searching ? (
            <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              searching...
            </span>
          ) : null}
          <kbd className="cockpit-kbd shrink-0">Esc</kbd>
        </div>

        {activeRemoteError ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3.5 py-1.5 text-2xs text-[var(--status-failed)]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              Remote thread search failed: {activeRemoteError}
            </span>
          </div>
        ) : null}

        {continueSearch ? (
          <button
            type="button"
            disabled={searching}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.stopPropagation();
            }}
            onClick={() => {
              continueSearch();
              inputRef.current?.focus();
            }}
            className="w-full cursor-pointer px-3 py-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
          >
            {activeRemoteError ? "Retry search" : "Continue search"}
          </button>
        ) : null}

        <div
          id={listboxId}
          role="listbox"
          aria-label="Command palette results"
          className="max-h-[55vh] overflow-x-hidden overflow-y-auto p-1.5"
        >
          {allEntries.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--ink-muted)]">
              {searching
                ? "Searching threads..."
                : continueSearch
                  ? "Search incomplete."
                  : "No matching commands or threads."}
            </div>
          ) : (
            <div className="space-y-2.5">
              {sections.map((section) => (
                <div key={section.label} role="group" aria-label={section.label}>
                  <div className="px-2 py-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
                    {section.label}
                  </div>
                  <div className="space-y-0.5">
                    {section.entries.map((entry, index) =>
                      entry.kind === "action"
                        ? renderActionRow(entry, section.offset + index)
                        : renderThreadRow(entry, section.offset + index),
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2 text-2xs text-[var(--ink-muted)]">
          <span className="inline-flex flex-wrap items-center gap-2">
            <Command className="h-3 w-3 shrink-0" />
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">↑↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">Enter</kbd>
              <span>Run</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="cockpit-kbd">Esc</kbd>
              <span>Close</span>
            </span>
          </span>
          <span className="tabular-nums font-mono">{allEntries.length} items</span>
        </div>
      </div>
    </div>
  );
}

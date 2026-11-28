import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Columns2,
  Command,
  FolderPlus,
  Keyboard,
  LayoutPanelLeft,
  ListTodo,
  PanelRight,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  SplitSquareHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { selectNextNeedsYouThreadId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveCompareCandidateKeys, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { isListedOrchestratorThread, isThreadSettled } from "../state/shellReducer.ts";
import {
  RIGHT_PANEL_OVERLAY_BREAKPOINT_PX,
  SIDEBAR_OVERLAY_BREAKPOINT_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
} from "../state/workspaceLayout.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";

const SEARCH_DEBOUNCE_MS = 150;
const MIN_REMOTE_SEARCH_LENGTH = 2;
const MAX_REMOTE_SEARCH_LENGTH = 200;
const EMPTY_QUERY_PRIMARY_ACTION_COUNT = 6;
const EMPTY_SUBAGENTS: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_PINNED_KEYS: ReadonlyArray<string> = [];

interface ScopedRemoteSearchResult {
  readonly query: string;
  readonly data: WireOrchestrationV2SearchThreadsResult;
}

interface ScopedRemoteSearchError {
  readonly query: string;
  readonly message: string;
}

export interface CommandPaletteProps {
  readonly onStartDraft: (projectId?: string | null) => void;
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

function isEntryDisabled(entry: PaletteEntry): boolean {
  return entry.kind === "action" && entry.disabled === true;
}

function findFirstEnabledIndex(entries: ReadonlyArray<PaletteEntry>): number {
  const index = entries.findIndex((entry) => !isEntryDisabled(entry));
  return index === -1 ? 0 : index;
}

export function CommandPalette({ onStartDraft }: CommandPaletteProps) {
  const shell = useCockpitStore((state) => state.shell);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const activeProjection = useCockpitStore((state) => state.activeThread.projection);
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
  const selectThread = useCockpitStore((state) => state.selectThread);
  const setCommandPaletteOpen = useCockpitStore((state) => state.setCommandPaletteOpen);
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setHalfTileMode = useCockpitStore((state) => state.setHalfTileMode);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const openAddProjectModal = useCockpitStore((state) => state.openAddProjectModal);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const searchThreads = useCockpitStore((state) => state.searchThreads);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [remoteResult, setRemoteResult] = useState<ScopedRemoteSearchResult | null>(null);
  const [remoteError, setRemoteError] = useState<ScopedRemoteSearchError | null>(null);
  const [searching, setSearching] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchRequestIdRef = useRef(0);
  const olderSettledBefore = shell.olderSettled?.before;

  useRestoreFocus(true, inputRef);

  const hasActiveThread = activeThreadId !== null;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces server-side thread & message search across settled threads
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < MIN_REMOTE_SEARCH_LENGTH) {
      searchRequestIdRef.current += 1;
      return;
    }

    const cappedQuery = trimmed.slice(0, MAX_REMOTE_SEARCH_LENGTH);
    const requestId = ++searchRequestIdRef.current;
    const timer = setTimeout(() => {
      setSearching(true);
      setRemoteError(null);
      void searchThreads({
        query: cappedQuery,
        limit: 25,
        ...(olderSettledBefore ? { olderSettledBefore } : {}),
      })
        .then((result) => {
          if (searchRequestIdRef.current !== requestId) return;
          setRemoteResult({ query: trimmed, data: result });
          setRemoteError(null);
        })
        .catch((error: unknown) => {
          if (searchRequestIdRef.current !== requestId) return;
          setRemoteResult(null);
          setRemoteError({
            query: trimmed,
            message: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          if (searchRequestIdRef.current === requestId) {
            setSearching(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [olderSettledBefore, query, searchThreads]);

  const quickActions = useMemo<ReadonlyArray<QuickActionEntry>>(() => {
    const close = () => setCommandPaletteOpen(false);
    const canCompare = compareOpen || (hasActiveThread && compareCandidateCount >= 2);
    return [
      {
        kind: "action",
        id: "action:new-thread",
        label: "New thread",
        keywords: "draft create compose start",
        icon: <Plus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <FolderPlus className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <Settings className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <LayoutPanelLeft className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
        run: () => {
          const state = useCockpitStore.getState();
          if (readViewportWidth() >= SIDEBAR_OVERLAY_BREAKPOINT_PX) {
            if (state.uiPrefs.sidebarCollapsed && state.navOverlayOpen) {
              state.setNavOverlayOpen(false);
            }
            state.toggleSidebarCollapsed();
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
        icon: <PanelRight className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
        run: () => {
          const state = useCockpitStore.getState();
          if (state.activeThreadId) {
            const agents = selectFleetAgentsForThread({
              threadId: state.activeThreadId,
              telemetryByKey: subagentTelemetryByKey,
              summaries: threadSubagents,
              projection: activeProjection,
            });
            const visible = resolveEffectiveFleetOpen(
              readViewportWidth(),
              agents.length,
              state.fleetOpenByThreadId[state.activeThreadId],
            );
            setFleetRailOpen(state.activeThreadId, !visible);
          }
          close();
        },
      },
      {
        kind: "action",
        id: "action:jump-needs-you",
        label: "Jump to Next Needs You",
        keywords: "approval question secret blocked pending",
        shortcut: "Alt+U",
        icon: <AlertTriangle className="h-3.5 w-3.5 text-[var(--status-needs-you)]" />,
        run: () => {
          const state = useCockpitStore.getState();
          const nextId = selectNextNeedsYouThreadId(state.shell, state.activeThreadId);
          if (state.compareOpen) {
            setCompareOpen(false);
          }
          if (state.navOverlayOpen) {
            setNavOverlayOpen(false);
          }
          if (nextId !== null && nextId !== state.activeThreadId) {
            selectThread(nextId);
          }
          const targetThreadId = nextId ?? state.activeThreadId;
          if (readViewportWidth() <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX) {
            if (state.halfTileMode === "inspect") {
              setHalfTileMode("orchestrate");
            }
            if (useCockpitStore.getState().inspectedChild.target !== null) {
              inspectSubagent(null);
            }
            if (
              targetThreadId !== null &&
              useCockpitStore.getState().fleetOpenByThreadId[targetThreadId] === true
            ) {
              setFleetRailOpen(targetThreadId, false);
            }
          }
          requestFocusNeedsYou();
          close();
        },
      },
      {
        kind: "action",
        id: "action:toggle-tasklist",
        label: "Toggle Run Control Bar / Tasklist",
        keywords: "tasklist task list run bar plan checklist steps",
        shortcut: "Alt+T",
        disabled: !hasActiveThread,
        disabledReason: "No active thread",
        icon: <ListTodo className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
        run: () => {
          close();
          globalThis.window?.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "t",
              code: "KeyT",
              altKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        },
      },
      {
        kind: "action",
        id: "action:toggle-compare",
        label: "Toggle Council Compare",
        keywords: "compare synthesis subagents diff",
        shortcut: "Alt+C",
        disabled: !canCompare,
        disabledReason: hasActiveThread ? "Needs 2+ agents" : "No active thread",
        icon: <Columns2 className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <SplitSquareHorizontal className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        id: "action:configure-providers",
        label: "Configure Providers",
        keywords: "providers auth codex claude antigravity gemini glm login models",
        icon: <Server className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <Keyboard className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <Radio className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
        icon: <RefreshCw className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />,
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
    inspectSubagent,
    onStartDraft,
    openAddProjectModal,
    openSettingsModal,
    refreshProviders,
    requestFocusNeedsYou,
    selectThread,
    setCommandPaletteOpen,
    setCompareOpen,
    setFleetRailOpen,
    setHalfTileMode,
    setNavOverlayOpen,
    subagentTelemetryByKey,
    threadSubagents,
  ]);

  const trimmedQuery = query.trim();
  const isEmptyQuery = trimmedQuery.length === 0;

  const filteredActions = useMemo(() => {
    const lower = trimmedQuery.toLowerCase();
    if (lower.length === 0) return quickActions;
    return quickActions.filter(
      (action) =>
        action.label.toLowerCase().includes(lower) ||
        action.keywords.toLowerCase().includes(lower) ||
        (action.shortcut?.toLowerCase().includes(lower) ?? false),
    );
  }, [quickActions, trimmedQuery]);

  const primaryEmptyActions = useMemo(
    () => (isEmptyQuery ? filteredActions.slice(0, EMPTY_QUERY_PRIMARY_ACTION_COUNT) : []),
    [filteredActions, isEmptyQuery],
  );
  const secondaryEmptyActions = useMemo(
    () => (isEmptyQuery ? filteredActions.slice(EMPTY_QUERY_PRIMARY_ACTION_COUNT) : []),
    [filteredActions, isEmptyQuery],
  );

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

    const activeRemoteData =
      trimmedQuery.length >= MIN_REMOTE_SEARCH_LENGTH &&
      remoteResult !== null &&
      remoteResult.query === trimmedQuery
        ? remoteResult.data
        : null;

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
  }, [remoteResult, shell.projectsById, shell.threadsById, trimmedQuery]);

  const activeRemoteError =
    trimmedQuery.length >= MIN_REMOTE_SEARCH_LENGTH &&
    remoteError !== null &&
    remoteError.query === trimmedQuery
      ? remoteError.message
      : null;

  const allEntries = useMemo<ReadonlyArray<PaletteEntry>>(
    () =>
      isEmptyQuery
        ? [...primaryEmptyActions, ...threadResults, ...secondaryEmptyActions]
        : [...filteredActions, ...threadResults],
    [filteredActions, isEmptyQuery, primaryEmptyActions, secondaryEmptyActions, threadResults],
  );

  const firstEnabledIndex = useMemo(() => findFirstEnabledIndex(allEntries), [allEntries]);

  const clampedIndex = useMemo(() => {
    if (allEntries.length === 0) return 0;
    const bounded = Math.min(selectedIndex, allEntries.length - 1);
    if (!isEntryDisabled(allEntries[bounded]!)) {
      return bounded;
    }
    return firstEnabledIndex;
  }, [allEntries, firstEnabledIndex, selectedIndex]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps keyboard-highlighted palette option scrolled into view inside overflow listbox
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
      event.preventDefault();
      executeEntry(allEntries[clampedIndex]);
    }
  };

  const renderActionRow = (action: QuickActionEntry, flatIndex: number) => {
    const isActive = flatIndex === clampedIndex && !action.disabled;
    return (
      <button
        key={action.id}
        ref={(el) => {
          optionRefs.current[flatIndex] = el;
        }}
        type="button"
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
        ref={(el) => {
          optionRefs.current[flatIndex] = el;
        }}
        type="button"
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
              setRemoteError(null);
              if (nextValue.trim().length < MIN_REMOTE_SEARCH_LENGTH) {
                setRemoteResult(null);
                setSearching(false);
              }
            }}
            placeholder="Type a command or search threads..."
            aria-label="Search commands and threads"
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {searching && trimmedQuery.length >= MIN_REMOTE_SEARCH_LENGTH ? (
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

        <div
          role="listbox"
          aria-label="Command palette results"
          className="max-h-[55vh] overflow-x-hidden overflow-y-auto p-1.5"
        >
          {allEntries.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--ink-muted)]">
              No matching commands or threads.
            </div>
          ) : isEmptyQuery ? (
            <div className="space-y-2.5">
              {primaryEmptyActions.length > 0 ? (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                    Quick Actions
                  </div>
                  <div className="space-y-0.5">
                    {primaryEmptyActions.map((action, index) => renderActionRow(action, index))}
                  </div>
                </div>
              ) : null}

              {threadResults.length > 0 ? (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                    Recent Threads
                  </div>
                  <div className="space-y-0.5">
                    {threadResults.map((entry, localIndex) =>
                      renderThreadRow(entry, primaryEmptyActions.length + localIndex),
                    )}
                  </div>
                </div>
              ) : null}

              {secondaryEmptyActions.length > 0 ? (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                    More Actions
                  </div>
                  <div className="space-y-0.5">
                    {secondaryEmptyActions.map((action, localIndex) =>
                      renderActionRow(
                        action,
                        primaryEmptyActions.length + threadResults.length + localIndex,
                      ),
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredActions.length > 0 ? (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                    Actions
                  </div>
                  <div className="space-y-0.5">
                    {filteredActions.map((action, index) => renderActionRow(action, index))}
                  </div>
                </div>
              ) : null}

              {threadResults.length > 0 ? (
                <div>
                  <div className="px-2 py-1 text-2xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                    Threads
                  </div>
                  <div className="space-y-0.5">
                    {threadResults.map((entry, localIndex) =>
                      renderThreadRow(entry, filteredActions.length + localIndex),
                    )}
                  </div>
                </div>
              ) : null}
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

import type { WireOrchestrationV2SubagentSummary } from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Columns2,
  Copy,
  FolderGit2,
  GitBranch,
  GitFork,
  MoreHorizontal,
  OctagonX,
  PanelLeft,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Square,
  WifiOff,
} from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import {
  formatCompactTokens,
  newClientId,
  resolvePreferredEditor,
  selectNextNeedsYouThreadId,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveCompareCandidateKeys, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { isThreadSettled, selectGlobalNeedsYouCount } from "../state/shellReducer.ts";
import { summarizeFleet, type FleetSummaryCounts } from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectContextWindowUsage,
  type ThreadContextWindowUsage,
} from "../state/threadSync.ts";
import { readViewportWidth, resolveEffectiveFleetOpen } from "../state/workspaceLayout.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";

const PullRequestPill = retryableLazy(() =>
  import("./PullRequestPill.tsx").then((mod) => ({ default: mod.PullRequestPill })),
);

const ContextBreakdownPopover = retryableLazy(() =>
  import("./ContextBreakdownPopover.tsx").then((mod) => ({
    default: mod.ContextBreakdownPopover,
  })),
);

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];

export interface StreamHeaderProps {
  readonly isHalfTile?: boolean | undefined;
  readonly fleetVisible?: boolean | undefined;
  readonly inspectorVisible?: boolean | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly isSidebarCollapsed?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
}

const FLEET_TONE_DOT_COLOR: Readonly<Record<FleetSummaryCounts["worstTone"], string>> = {
  needs_you: "var(--status-needs-you)",
  failed: "var(--status-failed)",
  working: "var(--status-working)",
  success: "var(--status-success)",
  muted: "var(--ink-muted)",
};

function formatContextBreakdownTitle(usage: ThreadContextWindowUsage): string {
  const parts: string[] = [
    usage.maxTokens !== null
      ? `Context: ${usage.usedTokens.toLocaleString()} / ${usage.maxTokens.toLocaleString()} tokens`
      : `Context: ${usage.usedTokens.toLocaleString()} tokens`,
  ];
  if (usage.percent !== null) {
    parts.push(`${Math.round(usage.percent)}%`);
  }
  if (usage.inputTokens !== undefined) {
    parts.push(`Input: ${usage.inputTokens.toLocaleString()}`);
  }
  if (usage.outputTokens !== undefined) {
    parts.push(`Output: ${usage.outputTokens.toLocaleString()}`);
  }
  if (usage.cachedInputTokens !== undefined) {
    parts.push(`Cached: ${usage.cachedInputTokens.toLocaleString()}`);
  }
  if (usage.autoCompactThreshold !== undefined) {
    parts.push(`Auto-compact: ${usage.autoCompactThreshold.toLocaleString()}`);
  }
  return parts.join(" | ");
}

export function StreamHeader({
  fleetVisible,
  inspectorVisible,
  showNavToggle = false,
  isSidebarCollapsed = false,
  onOpenNav,
}: StreamHeaderProps = {}) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const shell = useCockpitStore((state) => state.shell);
  const activeThreadId = useCockpitStore((state) => state.activeThreadId);
  const shellThread = useCockpitStore((state) =>
    state.activeThreadId ? (state.shell.threadsById[state.activeThreadId] ?? null) : null,
  );
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsEntries = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.threadSubagentsByThreadId[state.activeThreadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES)
      : EMPTY_SUBAGENT_SUMMARIES,
  );
  const pinnedCompareKeys = useCockpitStore((state) =>
    state.activeThreadId
      ? (state.pinnedCompareKeysByThreadId[state.activeThreadId] ?? EMPTY_STRINGS)
      : EMPTY_STRINGS,
  );
  const fleetOpenByThreadId = useCockpitStore((state) => state.fleetOpenByThreadId);
  const inspectedChildTarget = useCockpitStore((state) => state.inspectedChild.target);
  const compareOpen = useCockpitStore((state) => state.compareOpen);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const forceStopThread = useCockpitStore((state) => state.forceStopThread);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [stopping, setStopping] = useState(false);
  const [menuOpenThreadId, setMenuOpenThreadId] = useState<string | null>(null);
  const [contextPopoverThreadId, setContextPopoverThreadId] = useState<string | null>(null);

  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);
  const contextContainerRef = useRef<HTMLDivElement | null>(null);
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const committedRef = useRef(false);
  const restoreTitleFocusRef = useRef(false);

  const menuOpen = activeThreadId !== null && menuOpenThreadId === activeThreadId;
  const contextPopoverOpen = activeThreadId !== null && contextPopoverThreadId === activeThreadId;

  const closeMenu = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setMenuOpenThreadId(null);
    if (options?.restoreFocus) {
      menuTriggerRef.current?.focus();
    }
  }, []);

  const closeContextPopover = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setContextPopoverThreadId(null);
    if (options?.restoreFocus) {
      contextTriggerRef.current?.focus();
    }
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores keyboard focus to the title button after cancelling inline title edit via Escape
  useEffect(() => {
    if (!editingTitle && restoreTitleFocusRef.current) {
      restoreTitleFocusRef.current = false;
      titleButtonRef.current?.focus();
    }
  }, [editingTitle]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes thread overflow menu on outside pointerdown or capture-phase Escape without cascading to panels underneath
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && menuContainerRef.current?.contains(target)) return;
      closeMenu();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu({ restoreFocus: true });
      }
    };
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closeMenu, menuOpen]);

  const fleetAgents = useMemo(() => {
    if (!activeThreadId) return [];
    return selectFleetAgentsForThread({
      threadId: activeThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: threadSubagentsEntries,
      projection,
    });
  }, [activeThreadId, projection, subagentTelemetryByKey, threadSubagentsEntries]);

  const fleetSummary = useMemo(
    () => summarizeFleet(fleetAgents, shell.threadsById),
    [fleetAgents, shell.threadsById],
  );

  const compareCandidateKeys = useMemo(
    () => resolveCompareCandidateKeys(fleetAgents, pinnedCompareKeys),
    [fleetAgents, pinnedCompareKeys],
  );

  const globalNeedsYouCount = useMemo(() => selectGlobalNeedsYouCount(shell), [shell]);

  const thread = projection?.thread ?? shellThread;
  if (!activeThreadId || !thread) return null;

  const project = shell.projectsById[thread.projectId] ?? null;
  const activeRun = selectActiveRun(projection);
  const contextUsage = selectContextWindowUsage(projection);
  const settled = isThreadSettled(thread);
  const isPinned = (thread.pinnedAt ?? shellThread?.pinnedAt) != null;
  const stopRequested =
    shellThread?.latestRunStopRequested === true ||
    (thread as { readonly latestRunStopRequested?: boolean }).latestRunStopRequested === true;
  const cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  const totalAgentCount = fleetSummary.total;
  const activeAgentCount = fleetSummary.running + fleetSummary.needsYou;
  const compareCandidateCount = compareCandidateKeys.length;
  const effectiveInspectorVisible = inspectorVisible ?? inspectedChildTarget !== null;

  const effectiveFleetVisible =
    fleetVisible ??
    resolveEffectiveFleetOpen(
      readViewportWidth(),
      totalAgentCount,
      fleetOpenByThreadId[activeThreadId],
    );

  const handleToggleFleet = () => {
    if (!effectiveFleetVisible && effectiveInspectorVisible) {
      inspectSubagent(null);
      setFleetRailOpen(activeThreadId, true);
      return;
    }
    setFleetRailOpen(activeThreadId, !effectiveFleetVisible);
  };

  const handleJumpNeedsYou = () => {
    const nextId = selectNextNeedsYouThreadId(shell, activeThreadId);
    if (nextId !== null && nextId !== activeThreadId) {
      selectThread(nextId);
    }
    requestFocusNeedsYou();
  };

  const handleToggleCompare = () => {
    if (!compareOpen && compareCandidateCount < 2) return;
    setCompareOpen(!compareOpen);
  };

  const startEditingTitle = () => {
    committedRef.current = false;
    restoreTitleFocusRef.current = false;
    setTitleDraft(thread.title);
    setEditingTitle(true);
  };

  const commitTitle = (event?: FormEvent) => {
    event?.preventDefault();
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed.length === 0 || trimmed === thread.title) return;
    void dispatchCommand({
      type: "thread.metadata.update",
      commandId: newClientId("cmd"),
      threadId: thread.id,
      title: trimmed,
    }).catch(() => undefined);
  };

  const handleStop = async () => {
    if (!activeRun || stopping) return;
    setStopping(true);
    try {
      await dispatchCommand({
        type: "run.interrupt",
        commandId: newClientId("cmd"),
        threadId: thread.id,
        runId: activeRun.id,
      });
    } finally {
      setStopping(false);
    }
  };

  const handleForceStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await forceStopThread(thread.id, activeRun?.id);
    } finally {
      setStopping(false);
    }
  };

  const handleFork = async () => {
    const targetThreadId = newClientId("thread");
    await dispatchCommand({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: newClientId("cmd"),
      sourceThreadId: thread.id,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
    });
    selectThread(targetThreadId);
  };

  const handleToggleSettle = () => {
    void dispatchCommand(
      settled
        ? {
            type: "thread.unsettle",
            commandId: newClientId("cmd"),
            threadId: thread.id,
            reason: "user",
          }
        : {
            type: "thread.settle",
            commandId: newClientId("cmd"),
            threadId: thread.id,
          },
    ).catch(() => undefined);
  };

  const handleTogglePin = () => {
    void dispatchCommand(
      isPinned
        ? { type: "thread.unpin", commandId: newClientId("cmd"), threadId: thread.id }
        : { type: "thread.pin", commandId: newClientId("cmd"), threadId: thread.id },
    ).catch(() => undefined);
  };

  const handleOpenWorkspace = () => {
    if (!cwd) return;
    const editor = resolvePreferredEditor(availableEditors);
    void openInEditor({ editor, cwd }).catch(() => undefined);
  };

  const handleCopyThreadId = () => {
    try {
      const result = globalThis.navigator?.clipboard?.writeText(thread.id);
      void Promise.resolve(result).catch(() => undefined);
    } catch {
      // Clipboard write may be unavailable in restricted contexts.
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuListRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (items.length === 0) return;
    const currentIdx = items.findIndex((item) => item === globalThis.document?.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIdx + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const contextCritical =
    contextUsage !== null && contextUsage.percent !== null && contextUsage.percent >= 92;
  const contextWarn =
    contextUsage !== null &&
    ((contextUsage.percent !== null && contextUsage.percent >= 80) ||
      (contextUsage.autoCompactThreshold !== undefined &&
        contextUsage.usedTokens >= contextUsage.autoCompactThreshold));
  const contextBarColor = contextCritical
    ? "var(--status-failed)"
    : contextWarn
      ? "var(--status-needs-you)"
      : "var(--ink-secondary)";
  const contextPercentRounded =
    contextUsage !== null && contextUsage.percent !== null
      ? Math.round(contextUsage.percent)
      : null;

  const fleetNeedsYouTint =
    totalAgentCount > 0 && fleetSummary.worstTone === "needs_you" && !effectiveFleetVisible;

  return (
    <>
      <header
        data-stream-header={thread.id}
        className="h-[var(--topbar-height)] shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3.5 @container/header"
      >
        <div className="flex h-full w-full flex-nowrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {showNavToggle && onOpenNav ? (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={onOpenNav}
                  aria-label="Open navigation"
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {isSidebarCollapsed ? (
                    <PanelLeftOpen className="h-4 w-4" />
                  ) : (
                    <PanelLeft className="h-4 w-4" />
                  )}
                </button>
                {globalNeedsYouCount > 0 ? (
                  <button
                    type="button"
                    onClick={handleJumpNeedsYou}
                    data-collapsed-needs-you-badge="true"
                    aria-label={`Jump to next thread needing attention (${globalNeedsYouCount})`}
                    className="tabular-nums inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--status-needs-you-surface)] px-2 font-mono text-2xs font-medium text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
                  >
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-needs-you)]"
                    />
                    <span>{globalNeedsYouCount}</span>
                  </button>
                ) : null}
              </div>
            ) : null}

            <span
              className="inline-flex shrink-0 items-center"
              // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces project workspace path on hover
              title={project?.workspaceRoot}
            >
              <ProjectFavicon project={project} title={project?.title ?? "Scratch"} size="sm" />
            </span>

            {project ? (
              <>
                <span className="hidden max-w-[140px] shrink-0 truncate text-xs text-[var(--ink-muted)] @[840px]/header:inline">
                  {project.title}
                </span>
                <span
                  aria-hidden="true"
                  className="hidden shrink-0 text-xs text-[var(--ink-faint)] @[840px]/header:inline"
                >
                  /
                </span>
              </>
            ) : null}

            {editingTitle ? (
              <form onSubmit={commitTitle} className="min-w-[140px] flex-1">
                <input
                  type="text"
                  autoFocus
                  value={titleDraft}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onBlur={() => commitTitle()}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      committedRef.current = true;
                      restoreTitleFocusRef.current = true;
                      setTitleDraft(thread.title);
                      setEditingTitle(false);
                    }
                  }}
                  aria-label="Thread title"
                  className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-focus)] bg-[var(--surface-panel)] px-2 py-0.5 text-sm font-medium tracking-[-0.01em] text-[var(--ink-primary)] focus:outline-none"
                />
              </form>
            ) : (
              <div className="group/title flex min-w-[140px] flex-1 items-center gap-1">
                <button
                  ref={titleButtonRef}
                  type="button"
                  onDoubleClick={startEditingTitle}
                  // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces full thread title and double-click rename hint
                  title={thread.title || "Untitled thread"}
                  aria-label={`Thread title: ${thread.title || "Untitled thread"}`}
                  className="min-w-0 max-w-full cursor-default truncate rounded-[var(--radius-control)] px-1 py-0.5 text-left text-sm font-medium tracking-[-0.01em] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                >
                  {thread.title || "Untitled thread"}
                </button>
                <button
                  type="button"
                  onClick={startEditingTitle}
                  aria-label="Rename thread"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] opacity-0 transition-opacity group-hover/title:opacity-100 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:opacity-100"
                >
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            )}

            {thread.branch || thread.worktreePath ? (
              <button
                type="button"
                onClick={handleOpenWorkspace}
                aria-label="Open thread workspace in editor"
                className="hidden max-w-[150px] shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-1 font-mono text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] @[640px]/header:inline-flex"
              >
                {thread.worktreePath ? (
                  <FolderGit2 className="h-3 w-3 shrink-0" />
                ) : (
                  <GitBranch className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{thread.branch || "worktree"}</span>
              </button>
            ) : null}

            {(thread.pullRequests?.length ?? 0) > 0 ||
            thread.linkedPullRequest != null ||
            thread.branchPullRequest != null ? (
              <PanelErrorBoundary panelName="Pull Requests" inline={true}>
                <Suspense fallback={null}>
                  <PullRequestPill thread={thread} />
                </Suspense>
              </PanelErrorBoundary>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-nowrap items-center gap-1">
            {contextUsage !== null ? (
              <div ref={contextContainerRef} className="relative shrink-0">
                <button
                  ref={contextTriggerRef}
                  type="button"
                  onClick={() =>
                    setContextPopoverThreadId((prev) =>
                      prev === activeThreadId ? null : activeThreadId,
                    )
                  }
                  aria-haspopup="dialog"
                  aria-expanded={contextPopoverOpen}
                  // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces full token breakdown on hover
                  title={formatContextBreakdownTitle(contextUsage)}
                  aria-label={`Context window ${formatCompactTokens(contextUsage.usedTokens)} tokens used`}
                  className={`${
                    contextWarn ? "inline-flex" : "hidden @[760px]/header:inline-flex"
                  } h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-xs tabular-nums transition-colors ${
                    contextPopoverOpen
                      ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                      : contextCritical
                        ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20"
                        : contextWarn
                          ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
                          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {contextWarn ? (
                    <span
                      data-context-warn-badge="true"
                      className="inline-flex items-center gap-1 font-mono text-2xs font-medium @[760px]/header:hidden"
                    >
                      {contextPercentRounded !== null ? (
                        `${contextPercentRounded}%`
                      ) : (
                        <>
                          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>
                            {Number.isFinite(contextUsage.usedTokens) && contextUsage.usedTokens > 0
                              ? formatCompactTokens(contextUsage.usedTokens)
                              : "Warn"}
                          </span>
                        </>
                      )}
                    </span>
                  ) : null}
                  <span
                    className={`${
                      contextWarn ? "hidden @[760px]/header:inline-flex" : "inline-flex"
                    } items-center gap-1.5`}
                  >
                    <span className="h-[3px] w-7 overflow-hidden rounded-full bg-[var(--surface-active)]">
                      <span
                        data-context-meter-bar="true"
                        className="block h-full rounded-full"
                        style={{
                          width: `${Math.min(100, Math.max(4, contextUsage.percent ?? 10))}%`,
                          backgroundColor: contextBarColor,
                        }}
                      />
                    </span>
                    <span className="font-mono text-2xs">
                      {formatCompactTokens(contextUsage.usedTokens)}
                      {contextUsage.maxTokens !== null
                        ? `/${formatCompactTokens(contextUsage.maxTokens)}`
                        : ""}
                    </span>
                  </span>
                </button>

                {contextPopoverOpen ? (
                  <PanelErrorBoundary
                    panelName="Context Window"
                    inline={true}
                    onDismiss={() => closeContextPopover()}
                  >
                    <Suspense fallback={null}>
                      <ContextBreakdownPopover
                        usage={contextUsage}
                        containerRef={contextContainerRef}
                        onClose={closeContextPopover}
                      />
                    </Suspense>
                  </PanelErrorBoundary>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              onClick={handleToggleFleet}
              aria-label="Toggle Fleet Rail (Alt+3)"
              aria-pressed={effectiveFleetVisible}
              className={`inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-control)] text-xs transition-colors ${
                totalAgentCount > 0 ? "px-2" : "w-7"
              } ${
                effectiveFleetVisible
                  ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                  : fleetNeedsYouTint
                    ? "bg-[var(--status-needs-you-surface)] font-medium text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
                    : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5 shrink-0" />
              {totalAgentCount > 0 ? (
                <>
                  <span
                    data-fleet-status-dot={fleetSummary.worstTone}
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: FLEET_TONE_DOT_COLOR[fleetSummary.worstTone] }}
                  />
                  <span className="tabular-nums font-mono text-2xs">
                    {activeAgentCount > 0
                      ? `${activeAgentCount}/${totalAgentCount}`
                      : totalAgentCount}
                  </span>
                </>
              ) : null}
            </button>

            {compareCandidateCount >= 2 || compareOpen ? (
              <button
                type="button"
                onClick={handleToggleCompare}
                aria-label="Toggle Council Compare (Alt+C)"
                aria-pressed={compareOpen}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-xs ${
                  compareOpen
                    ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <Columns2 className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden @[480px]/header:inline">Compare</span>
              </button>
            ) : null}

            {activeRun && stopRequested ? (
              <button
                type="button"
                disabled={stopping}
                onClick={() => void handleForceStop()}
                aria-label="Force stop thread"
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-2 text-xs font-medium text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20 disabled:opacity-50"
              >
                <OctagonX className="h-3.5 w-3.5 shrink-0" />
                <span>Force stop</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={handleToggleSettle}
              aria-label={settled ? "Unsettle thread" : "Settle thread"}
              className="hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] @[920px]/header:inline-flex"
            >
              {settled ? (
                <ArchiveRestore className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
            </button>

            <div ref={menuContainerRef} className="relative shrink-0">
              <button
                ref={menuTriggerRef}
                type="button"
                onClick={() =>
                  setMenuOpenThreadId((prev) => (prev === activeThreadId ? null : activeThreadId))
                }
                aria-label="Thread actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className={`inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] ${
                  menuOpen
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {menuOpen ? (
                <div
                  ref={menuListRef}
                  role="menu"
                  aria-label="Thread actions"
                  onKeyDown={handleMenuKeyDown}
                  className="absolute top-full right-0 z-[var(--z-popover)] mt-1.5 w-52 rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 text-xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)]"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      closeMenu();
                      startEditingTitle();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <Pencil className="h-3.5 w-3.5 shrink-0" />
                    <span>Rename thread</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      closeMenu();
                      void handleFork().catch(() => undefined);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <GitFork className="h-3.5 w-3.5 shrink-0" />
                    <span>Fork thread</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      closeMenu();
                      handleToggleSettle();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {settled ? (
                      <ArchiveRestore className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <Archive className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{settled ? "Unsettle thread" : "Settle thread"}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      closeMenu();
                      handleTogglePin();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {isPinned ? (
                      <PinOff className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <Pin className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{isPinned ? "Unpin thread" : "Pin thread"}</span>
                  </button>

                  {activeRun ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={stopping}
                        onClick={() => {
                          closeMenu();
                          void handleStop().catch(() => undefined);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                      >
                        <Square className="h-3.5 w-3.5 shrink-0" />
                        <span>Stop</span>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        disabled={stopping}
                        onClick={() => {
                          closeMenu();
                          void handleForceStop().catch(() => undefined);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] disabled:opacity-50"
                      >
                        <OctagonX className="h-3.5 w-3.5 shrink-0" />
                        <span>Force stop</span>
                      </button>
                    </>
                  ) : null}

                  <div className="my-1 border-t border-[var(--hairline-subtle)]" />

                  <button
                    type="button"
                    role="menuitem"
                    disabled={!cwd}
                    onClick={() => {
                      closeMenu();
                      handleOpenWorkspace();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                    <span>Open workspace in editor</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      handleCopyThreadId();
                      closeMenu();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-card)] px-2.5 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <Copy className="h-3.5 w-3.5 shrink-0" />
                    <span>Copy thread ID</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      {connectionState !== "connected" ? (
        <div
          data-connection-banner="true"
          className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--status-needs-you)]/30 bg-[var(--status-needs-you-surface)] px-4 py-1 text-xs text-[var(--status-needs-you)]"
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            Connection {connectionState}. Changes will resume automatically when reconnected.
          </span>
        </div>
      ) : null}
    </>
  );
}

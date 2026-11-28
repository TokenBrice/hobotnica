import type {
  WireClaudeVilleFocusStatus,
  WireOrchestrationV2NativeChildStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  History,
  Layers,
  ListPlus,
  PanelLeft,
  Pin,
  RefreshCw,
  Square,
  Wrench,
  X,
} from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import {
  formatRelativeAge,
  newClientId,
  resolveComposerSendIntent,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectFleetAgentsForThread, type FleetAgentEntry } from "../state/fleetReducer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectActiveRun, selectPendingOperatorActions } from "../state/threadSync.ts";
import { HALF_TILE_BREAKPOINT_PX } from "../state/workspaceLayout.ts";
import { CommandRow } from "./CommandRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface LiveChildInspectorProps {
  readonly inspectorRef?: RefObject<HTMLElement | null> | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

type InspectorTab = "all" | "tools" | "final";

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const CV_FEEDBACK_DURATION_MS = 2_400;
const NOOP_OPEN_IMAGE = (_images: ReadonlyArray<LightboxImage>, _index: number) => undefined;

const TOOL_ITEM_TYPES = new Set<WireOrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

function readIsHalfTileViewport(): boolean {
  if (typeof globalThis.window?.innerWidth === "number") {
    return globalThis.window.innerWidth <= HALF_TILE_BREAKPOINT_PX;
  }
  return false;
}

function formatModelEffort(entry: FleetAgentEntry | null): string | null {
  if (!entry) return null;
  if (entry.model && entry.effort) return `${entry.model} · ${entry.effort}`;
  if (entry.model) return entry.model;
  if (entry.effort) return entry.effort;
  return null;
}

function labelForClaudeVilleStatus(status: WireClaudeVilleFocusStatus): string {
  switch (status) {
    case "focused":
      return "Focused";
    case "unreachable":
      return "Offline";
    case "rejected":
      return "Rejected";
  }
}

const NativeToolCallRow = memo(function NativeToolCallRow({
  name,
  input,
}: {
  readonly name: string;
  readonly input: string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex h-7 w-full cursor-pointer items-center gap-2 px-2.5 text-left text-xs hover:bg-[var(--surface-hover)]"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
        )}
        <Wrench className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--ink-secondary)]">
          {name}
        </span>
      </button>
      {expanded ? (
        <div className="border-t border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2">
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-code)] p-2 font-mono text-[11px] text-[var(--ink-secondary)]">
            {input || "(no input)"}
          </pre>
        </div>
      ) : null}
    </div>
  );
});

const FinalAnswerPane = memo(function FinalAnswerPane({
  markdown,
  emptyLabel,
  projectRoot,
  onOpenImage,
}: {
  readonly markdown: string | null;
  readonly emptyLabel: string;
  readonly projectRoot: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const [copied, setCopied] = useState(false);

  if (!markdown || markdown.trim().length === 0) {
    return (
      <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
        {emptyLabel}
      </div>
    );
  }

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(markdown).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="space-y-2 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 pb-1.5 text-[11px]">
        <span className="font-medium text-[var(--ink-secondary)]">Final Answer</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy final answer"
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <MarkdownContent markdown={markdown} projectRoot={projectRoot} onOpenImage={onOpenImage} />
    </div>
  );
});

export function LiveChildInspector({
  inspectorRef,
  showNavToggle,
  onOpenNav,
  onBack,
  onOpenImage,
  onForwardedShortcut,
}: LiveChildInspectorProps) {
  const target = useCockpitStore((state) => state.inspectedChild.target);

  if (target === null) {
    return null;
  }

  return (
    <aside
      ref={inspectorRef}
      tabIndex={-1}
      aria-label="Live child inspector"
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] focus:outline-none"
    >
      <LiveChildInspectorBody
        key={target.subagentId}
        showNavToggle={showNavToggle}
        onOpenNav={onOpenNav}
        onBack={onBack}
        onOpenImage={onOpenImage}
        onForwardedShortcut={onForwardedShortcut}
      />
    </aside>
  );
}

function LiveChildInspectorBody({
  showNavToggle,
  onOpenNav,
  onBack,
  onOpenImage,
  onForwardedShortcut,
}: Omit<LiveChildInspectorProps, "inspectorRef">) {
  const inspectedChild = useCockpitStore((state) => state.inspectedChild);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const shell = useCockpitStore((state) => state.shell);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const pinnedCompareKeysByThreadId = useCockpitStore((state) => state.pinnedCompareKeysByThreadId);
  const inspectorSteerDraftsByChildKey = useCockpitStore(
    (state) => state.inspectorSteerDraftsByChildKey,
  );

  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const refreshNativeChildWork = useCockpitStore((state) => state.refreshNativeChildWork);
  const loadInspectedChildOlderHistory = useCockpitStore(
    (state) => state.loadInspectedChildOlderHistory,
  );
  const expandInspectedChildDeferredWork = useCockpitStore(
    (state) => state.expandInspectedChildDeferredWork,
  );
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const setInspectorSteerDraft = useCockpitStore((state) => state.setInspectorSteerDraft);
  const setHalfTileMode = useCockpitStore((state) => state.setHalfTileMode);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);

  const [isHalfTileViewport, setIsHalfTileViewport] = useState(readIsHalfTileViewport);
  const [activeTab, setActiveTab] = useState<InspectorTab>("all");
  const [mountedAtMs] = useState(() => Date.now());
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [sendingSteer, setSendingSteer] = useState(false);
  const [steerError, setSteerError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [cvBusy, setCvBusy] = useState(false);
  const [cvFeedback, setCvFeedback] = useState<string | null>(null);
  const cvTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const target = inspectedChild.target;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks viewport width for narrow/quarter-tile navigation controls
  useEffect(() => {
    if (showNavToggle !== undefined && onBack !== undefined) return;
    const handleResize = () => {
      setIsHalfTileViewport(readIsHalfTileViewport());
    };
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, [onBack, showNavToggle]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending ClaudeVille status feedback timer on unmount
  useEffect(() => {
    return () => {
      if (cvTimerRef.current !== null) {
        clearTimeout(cvTimerRef.current);
      }
    };
  }, []);

  const owningThreadId = target?.owningThreadId ?? null;
  const owningProjection =
    owningThreadId !== null && activeThread.threadId === owningThreadId
      ? activeThread.projection
      : null;
  const owningSummaries =
    owningThreadId !== null
      ? (threadSubagentsByThreadId[owningThreadId]?.entries ?? EMPTY_SUMMARIES)
      : EMPTY_SUMMARIES;

  const matchedEntry = useMemo<FleetAgentEntry | null>(() => {
    if (target === null || owningThreadId === null) return null;
    const entries = selectFleetAgentsForThread({
      threadId: owningThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: owningSummaries,
      projection: owningProjection,
    });
    return (
      entries.find(
        (entry) =>
          entry.key === target.key ||
          entry.subagentId === target.subagentId ||
          (target.childThreadId !== null && entry.childThreadId === target.childThreadId),
      ) ?? null
    );
  }, [owningProjection, owningSummaries, owningThreadId, subagentTelemetryByKey, target]);

  if (target === null) {
    return null;
  }

  // Fallback to subagentId preserves unsent drafts across late childThreadId key binding.
  const steerText =
    inspectorSteerDraftsByChildKey[target.key] ??
    (target.subagentId !== target.key
      ? inspectorSteerDraftsByChildKey[target.subagentId]
      : undefined) ??
    "";

  const updateSteerDraft = (nextValue: string) => {
    setInspectorSteerDraft(target.key, nextValue);
    if (target.subagentId !== target.key && target.subagentId in inspectorSteerDraftsByChildKey) {
      setInspectorSteerDraft(target.subagentId, "");
    }
  };

  const handleOpenImage = onOpenImage ?? NOOP_OPEN_IMAGE;
  const childProjection = inspectedChild.activeThread.projection;
  const childActiveRun = selectActiveRun(childProjection);
  const childPendingActions = selectPendingOperatorActions(childProjection);
  const childShellPendingRequest =
    target.childThreadId !== null
      ? (shell.threadsById[target.childThreadId]?.pendingRuntimeRequest ?? null)
      : null;
  const hasPendingAttention =
    childPendingActions.length > 0 ||
    (matchedEntry?.pendingActionCount ?? 0) > 0 ||
    childShellPendingRequest !== null;

  const firstPendingRequestId: string | null = (() => {
    for (const action of childPendingActions) {
      if (action.kind !== "secret" && action.requestId) {
        return action.requestId;
      }
    }
    for (const pending of matchedEntry?.pendingActions ?? []) {
      if (pending.requestId) {
        return pending.requestId;
      }
    }
    if (childShellPendingRequest?.id) {
      return childShellPendingRequest.id;
    }
    for (const action of childPendingActions) {
      if (action.kind === "secret" && action.turnItemId) {
        return action.turnItemId;
      }
    }
    for (const pending of matchedEntry?.pendingActions ?? []) {
      if (pending.turnItemId) {
        return pending.turnItemId;
      }
    }
    return null;
  })();

  const projectRoot =
    childProjection?.thread.worktreePath ??
    (childProjection
      ? (shell.projectsById[childProjection.thread.projectId]?.workspaceRoot ?? null)
      : null) ??
    owningProjection?.thread.worktreePath ??
    (owningProjection
      ? (shell.projectsById[owningProjection.thread.projectId]?.workspaceRoot ?? null)
      : null);

  const provider =
    matchedEntry?.providerDriver ||
    matchedEntry?.providerInstanceId ||
    childProjection?.thread.providerInstanceId;
  const providerMeta = resolveProviderVisualMeta(provider);
  const modelEffort =
    formatModelEffort(matchedEntry) ?? childProjection?.thread.modelSelection.model ?? null;
  const title = matchedEntry?.title ?? childProjection?.thread.title ?? target.subagentId;
  const startedAtMs =
    matchedEntry?.startedAtMs ??
    (childProjection ? Date.parse(childProjection.thread.createdAt) : mountedAtMs);
  const completedAtMs = matchedEntry?.completedAtMs ?? null;
  const isActive = matchedEntry?.isActive === true || childActiveRun !== null;
  const pinnedKeys = pinnedCompareKeysByThreadId[target.owningThreadId] ?? EMPTY_STRINGS;
  const isPinned = pinnedKeys.includes(target.key);

  const showBackButton = onBack !== undefined || (isHalfTileViewport && halfTileMode === "inspect");
  const handleBack = onBack ?? (() => setHalfTileMode("orchestrate"));
  const shouldShowNavToggle =
    showNavToggle ?? (onOpenNav !== undefined || showBackButton || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));

  const visibleRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> =
    childProjection?.visibleTurnItems ?? [];
  const toolRows = visibleRows.filter((row) => TOOL_ITEM_TYPES.has(row.item.type));

  const latestAppAssistantText = (() => {
    for (let idx = visibleRows.length - 1; idx >= 0; idx -= 1) {
      const item = visibleRows[idx]?.item;
      if (item?.type === "assistant_message" && item.text.trim().length > 0) {
        return item.text;
      }
    }
    const turnItems = childProjection?.turnItems ?? [];
    for (let idx = turnItems.length - 1; idx >= 0; idx -= 1) {
      const item = turnItems[idx];
      if (item?.type === "assistant_message" && item.text.trim().length > 0) {
        return item.text;
      }
    }
    return matchedEntry?.fullResult ?? matchedEntry?.resultPreview ?? null;
  })();

  const nativeSteps: ReadonlyArray<WireOrchestrationV2NativeChildStep> =
    inspectedChild.nativeWork?.steps ?? [];
  const keyedNativeSteps = nativeSteps.map((step) => {
    const seen = new Map<string, number>();
    const keyedToolCalls = step.toolCalls.map((call) => {
      const signature = `${call.name}:${call.input.slice(0, 64)}`;
      const occurrence = (seen.get(signature) ?? 0) + 1;
      seen.set(signature, occurrence);
      return {
        key: `${step.index}:${signature}:${occurrence}`,
        name: call.name,
        input: call.input,
      };
    });
    return {
      step,
      key: `${step.index}:${step.type}`,
      toolCalls: keyedToolCalls,
    };
  });
  const nativeToolCalls = keyedNativeSteps.flatMap((entry) => entry.toolCalls);
  const latestNativeStepText = (() => {
    for (let idx = nativeSteps.length - 1; idx >= 0; idx -= 1) {
      const text = nativeSteps[idx]?.text;
      if (text && text.trim().length > 0) return text;
    }
    return null;
  })();
  const nativeFinalAnswer =
    matchedEntry?.fullResult ?? matchedEntry?.resultPreview ?? latestNativeStepText;

  const isNativeSnapshotMode = target.origin === "provider_native" && target.childThreadId === null;
  const toolTabCount = isNativeSnapshotMode ? nativeToolCalls.length : toolRows.length;

  const showCvFeedback = (message: string) => {
    setCvFeedback(message);
    if (cvTimerRef.current !== null) {
      clearTimeout(cvTimerRef.current);
    }
    cvTimerRef.current = setTimeout(() => {
      setCvFeedback(null);
      cvTimerRef.current = null;
    }, CV_FEEDBACK_DURATION_MS);
  };

  const handleFocusClaudeVille = async () => {
    if (cvBusy) return;
    setCvBusy(true);
    try {
      const result = await focusInClaudeVille({
        threadId: target.childThreadId ?? target.owningThreadId,
        subagentId: target.subagentId,
        ...(matchedEntry?.nativeSessionId ? { nativeSessionId: matchedEntry.nativeSessionId } : {}),
        ...(matchedEntry?.providerDriver ? { provider: matchedEntry.providerDriver } : {}),
      });
      showCvFeedback(labelForClaudeVilleStatus(result.status));
    } catch {
      showCvFeedback("Offline");
    } finally {
      setCvBusy(false);
    }
  };

  const resolveStopRunId = (): string | null => {
    if (matchedEntry?.runId) return matchedEntry.runId;
    const waveId = matchedEntry?.waveId ?? "";
    const marker = waveId.indexOf(":wave-");
    if (marker > 0) return waveId.slice(0, marker);
    if (owningProjection !== null) {
      return selectActiveRun(owningProjection)?.id ?? owningProjection.runs.at(-1)?.id ?? null;
    }
    const owningShell = shell.threadsById[target.owningThreadId];
    return owningShell?.activeRunId ?? owningShell?.latestRunId ?? null;
  };

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      await stopSubagent(target.owningThreadId, {
        subagentId: target.subagentId,
        childThreadId: target.childThreadId,
        runId: resolveStopRunId(),
      });
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };

  const submitChildMessage = async (intent: "send" | "queue" | "steer") => {
    if (target.origin !== "app_owned" || target.childThreadId === null || sendingSteer) return;
    const submittedKey = target.key;
    const submittedSubagentId = target.subagentId;
    const submittedRaw = steerText;
    const trimmed = submittedRaw.trim();
    if (trimmed.length === 0) return;

    setSendingSteer(true);
    setSteerError(null);
    try {
      const commandId = newClientId("cmd");
      const messageId = newClientId("msg");

      if (intent === "steer" && childActiveRun !== null) {
        await dispatchCommand({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId,
          threadId: target.childThreadId,
          messageId,
          text: trimmed,
          attachments: [],
          deliveryIntent: "steer",
          dispatchMode: { type: "steer_active", targetRunId: childActiveRun.id },
        });
      } else if (intent === "queue" && childActiveRun !== null) {
        await dispatchCommand({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId,
          threadId: target.childThreadId,
          messageId,
          text: trimmed,
          attachments: [],
          explicitQueue: true,
          dispatchMode: { type: "queue_after_active" },
        });
      } else {
        await dispatchCommand({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId,
          threadId: target.childThreadId,
          messageId,
          text: trimmed,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }
      const latestDrafts = useCockpitStore.getState().inspectorSteerDraftsByChildKey;
      const currentDraft =
        latestDrafts[submittedKey] ??
        (submittedSubagentId !== submittedKey ? latestDrafts[submittedSubagentId] : undefined) ??
        "";
      if (currentDraft === submittedRaw) {
        setInspectorSteerDraft(submittedKey, "");
        if (submittedSubagentId !== submittedKey) {
          setInspectorSteerDraft(submittedSubagentId, "");
        }
      }
    } catch (error) {
      setSteerError(error instanceof Error ? error.message : String(error));
    } finally {
      setSendingSteer(false);
    }
  };

  const handleSteerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      const intent = resolveComposerSendIntent({
        hasActiveRun: childActiveRun !== null,
        ctrlOrMeta: event.ctrlKey || event.metaKey,
      });
      void submitChildMessage(intent);
    }
  };

  const tabs: ReadonlyArray<{ readonly id: InspectorTab; readonly label: string }> = [
    { id: "all", label: "All" },
    { id: "tools", label: "Tools" },
    { id: "final", label: "Final Answer" },
  ];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = tabs[(index + 1) % tabs.length];
      if (next) setActiveTab(next.id);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = tabs[(index - 1 + tabs.length) % tabs.length];
      if (prev) setActiveTab(prev.id);
    }
  };

  return (
    <>
      <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {shouldShowNavToggle ? (
            <button
              type="button"
              aria-label="Open navigation rail (Alt+1)"
              onClick={handleOpenNav}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
          ) : null}
          {showBackButton ? (
            <button
              type="button"
              aria-label="Back to thread stream"
              onClick={handleBack}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back</span>
            </button>
          ) : null}
          <span className="inline-flex shrink-0 items-center" aria-label={providerMeta.label}>
            <ProviderIcon provider={provider} size={15} colored />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="truncate text-sm font-medium text-[var(--ink-primary)]">{title}</h2>
              {!isNativeSnapshotMode ? (
                <span className="shrink-0 font-mono text-[10.5px] text-[var(--status-working)]">
                  live stream
                </span>
              ) : (
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] text-[var(--ink-muted)]">
                  <span>snapshot · refresh</span>
                  <button
                    type="button"
                    disabled={inspectedChild.nativeLoading}
                    aria-label="Refresh native child snapshot"
                    onClick={() => void refreshNativeChildWork().catch(() => undefined)}
                    className="inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                  >
                    <RefreshCw className="h-3 w-3" />
                  </button>
                </span>
              )}
            </div>
            {modelEffort || cvFeedback ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                {modelEffort ? <span className="truncate font-mono">{modelEffort}</span> : null}
                {cvFeedback ? (
                  <span role="status" className="shrink-0 font-mono text-[var(--ink-secondary)]">
                    · {cvFeedback}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <ElapsedTimer
            startedAtMs={startedAtMs}
            completedAtMs={completedAtMs}
            format="compact"
            className="mr-1 font-mono text-[11px] text-[var(--ink-muted)]"
          />

          <button
            type="button"
            aria-pressed={isPinned}
            aria-label={isPinned ? "Unpin from compare" : "Pin for compare"}
            onClick={() => togglePinForCompare(target.owningThreadId, target.key)}
            className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md ${
              isPinned
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            }`}
          >
            <Pin className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={cvBusy}
            aria-label="Open in ClaudeVille"
            onClick={() => void handleFocusClaudeVille()}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>

          {isActive ? (
            <button
              type="button"
              disabled={stopping}
              aria-label={stopping ? "Stopping agent" : "Stop agent"}
              onClick={() => void handleStop()}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-40"
            >
              <Square className="h-3.5 w-3.5" />
              <span className="sr-only">{stopping ? "Stopping..." : "Stop"}</span>
            </button>
          ) : null}

          <button
            type="button"
            aria-label="Close inspector"
            onClick={() => inspectSubagent(null)}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {stopError ? (
        <div
          role="alert"
          className="shrink-0 bg-[var(--status-failed-surface)] px-3 py-1 text-[11px] text-[var(--status-failed)]"
        >
          {stopError}
        </div>
      ) : null}

      <div className="shrink-0 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-3 py-1.5">
        <div
          role="tablist"
          aria-label="Child inspector tabs"
          className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--surface-subtle)] p-0.5"
        >
          {tabs.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium ${
                  selected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                <span>{tab.label}</span>
                {tab.id === "tools" ? (
                  <span className="tabular-nums font-mono text-[10px] opacity-75">
                    {toolTabCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3">
        {hasPendingAttention ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-3 py-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--status-needs-you)]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">This subagent has pending operator requests.</span>
            </span>
            <button
              type="button"
              onClick={() =>
                requestFocusNeedsYou({ childKey: target.key, requestId: firstPendingRequestId })
              }
              className="shrink-0 cursor-pointer rounded-lg bg-[var(--status-needs-you)] px-2.5 py-1 text-[11px] font-semibold text-[var(--surface-rail)] hover:opacity-90"
            >
              Review in Needs You
            </button>
          </div>
        ) : null}

        {!isNativeSnapshotMode ? (
          <>
            {inspectedChild.activeThread.hasMoreHistory ? (
              <div className="flex justify-center">
                <button
                  type="button"
                  disabled={inspectedChild.activeThread.loadingOlderHistory}
                  onClick={() => void loadInspectedChildOlderHistory().catch(() => undefined)}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--surface-subtle)] px-2.5 text-[11px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                >
                  <History className="h-3 w-3" />
                  {inspectedChild.activeThread.loadingOlderHistory
                    ? "Loading earlier..."
                    : "Load earlier"}
                </button>
              </div>
            ) : null}

            {activeTab === "all" ? (
              childProjection === null ? (
                <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-xs text-[var(--ink-muted)]">
                  {inspectedChild.activeThread.error ? (
                    <span className="text-[var(--status-failed)]">
                      {inspectedChild.activeThread.error}
                    </span>
                  ) : (
                    "Synchronizing child stream..."
                  )}
                </div>
              ) : visibleRows.length === 0 ? (
                <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                  No child activity yet.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {visibleRows.map((row) => {
                    const deferred = row.item.deferredWork;
                    const loadingDeferred =
                      deferred !== undefined &&
                      inspectedChild.activeThread.loadingDeferredWorkCursors[deferred.cursor] ===
                        true;
                    const rowThreadId =
                      row.sourceThreadId ||
                      row.item.threadId ||
                      target.childThreadId ||
                      target.owningThreadId;
                    const rowKey = `${row.sourceThreadId}:${row.sourceItemId}`;

                    return (
                      <div key={rowKey} className="space-y-1.5">
                        {deferred !== undefined ? (
                          <div className="flex justify-center">
                            <button
                              type="button"
                              disabled={loadingDeferred}
                              onClick={() =>
                                void expandInspectedChildDeferredWork(
                                  deferred.cursor,
                                  row.sourceItemId,
                                ).catch(() => undefined)
                              }
                              className="tabular-nums inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--surface-subtle)] px-2.5 text-[11px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                            >
                              <Layers className="h-3 w-3" />
                              {loadingDeferred
                                ? "Loading work steps..."
                                : `Show ${deferred.itemCount} collapsed work steps`}
                            </button>
                          </div>
                        ) : null}

                        {row.item.type === "user_message" ? (
                          <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-message)] px-3 py-2 text-xs">
                            <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--ink-muted)]">
                              <span className="font-medium text-[var(--ink-secondary)]">
                                Prompt
                              </span>
                              <span className="tabular-nums font-mono">
                                {formatRelativeAge(row.item.updatedAt)}
                              </span>
                            </div>
                            <div className="whitespace-pre-wrap leading-relaxed text-[var(--ink-primary)]">
                              {row.item.text}
                            </div>
                          </div>
                        ) : row.item.type === "assistant_message" ? (
                          <div className="px-0.5 py-1">
                            <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--ink-muted)]">
                              <span className="font-medium text-[var(--ink-muted)]">Assistant</span>
                              <span className="tabular-nums font-mono">
                                {formatRelativeAge(row.item.updatedAt)}
                              </span>
                            </div>
                            <MarkdownContent
                              markdown={row.item.text}
                              projectRoot={projectRoot}
                              onOpenImage={handleOpenImage}
                            />
                          </div>
                        ) : (
                          <CommandRow
                            threadId={rowThreadId}
                            sourceThreadId={row.sourceThreadId}
                            item={row.item}
                            projectRoot={projectRoot}
                            onOpenImage={handleOpenImage}
                            onForwardedShortcut={onForwardedShortcut}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            ) : activeTab === "tools" ? (
              toolRows.length === 0 ? (
                <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                  No tool calls yet.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {toolRows.map((row) => (
                    <CommandRow
                      key={`${row.sourceThreadId}:${row.sourceItemId}`}
                      threadId={
                        row.sourceThreadId ||
                        row.item.threadId ||
                        target.childThreadId ||
                        target.owningThreadId
                      }
                      sourceThreadId={row.sourceThreadId}
                      item={row.item}
                      projectRoot={projectRoot}
                      onOpenImage={handleOpenImage}
                      onForwardedShortcut={onForwardedShortcut}
                    />
                  ))}
                </div>
              )
            ) : (
              <FinalAnswerPane
                markdown={latestAppAssistantText}
                emptyLabel="No final answer yet."
                projectRoot={projectRoot}
                onOpenImage={handleOpenImage}
              />
            )}
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-subtle)] px-3 py-2 text-[11px]">
              <div className="flex min-w-0 items-center gap-2 text-[var(--ink-secondary)]">
                <span className="font-mono font-medium text-[var(--ink-primary)]">
                  Snapshot · provider_native
                </span>
                {inspectedChild.nativeLoading ? (
                  <span className="text-[var(--ink-muted)]">Refreshing...</span>
                ) : inspectedChild.nativeRefreshedAtMs !== null ? (
                  <span className="tabular-nums font-mono text-[10px] text-[var(--ink-muted)]">
                    updated {formatRelativeAge(inspectedChild.nativeRefreshedAtMs)}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                disabled={inspectedChild.nativeLoading}
                onClick={() => void refreshNativeChildWork().catch(() => undefined)}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>

            {inspectedChild.nativeError ? (
              <div
                role="alert"
                className="rounded-xl bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                {inspectedChild.nativeError}
              </div>
            ) : null}

            {activeTab === "all" ? (
              <div className="space-y-2.5">
                {inspectedChild.nativeWork?.prompt || matchedEntry?.promptPreview ? (
                  <div className="overflow-hidden rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]">
                    <button
                      type="button"
                      aria-expanded={promptExpanded}
                      onClick={() => setPromptExpanded((prev) => !prev)}
                      className="flex h-8 w-full cursor-pointer items-center gap-2 px-3 text-left text-xs hover:bg-[var(--surface-hover)]"
                    >
                      {promptExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                      )}
                      <span className="font-medium text-[var(--ink-secondary)]">Prompt</span>
                    </button>
                    {promptExpanded ? (
                      <div className="border-t border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2">
                        <MarkdownContent
                          markdown={
                            inspectedChild.nativeWork?.prompt || matchedEntry?.promptPreview || ""
                          }
                          projectRoot={projectRoot}
                          onOpenImage={handleOpenImage}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {keyedNativeSteps.length === 0 && !inspectedChild.nativeLoading ? (
                  <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                    No native steps captured yet. Use Refresh to pull the latest snapshot.
                  </div>
                ) : (
                  keyedNativeSteps.map(({ step, key, toolCalls }) => (
                    <div
                      key={key}
                      className="space-y-2 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--ink-muted)]">
                        <span className="tabular-nums font-mono font-medium text-[var(--ink-secondary)]">
                          Step {step.index + 1} · {step.type}
                        </span>
                        {step.status ? <span className="font-mono">{step.status}</span> : null}
                      </div>
                      {step.text ? (
                        <MarkdownContent
                          markdown={step.text}
                          projectRoot={projectRoot}
                          onOpenImage={handleOpenImage}
                        />
                      ) : null}
                      {toolCalls.length > 0 ? (
                        <div className="space-y-1">
                          {toolCalls.map((call) => (
                            <NativeToolCallRow key={call.key} name={call.name} input={call.input} />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}

                {inspectedChild.nativeWork?.truncated ? (
                  <p className="font-mono text-[10.5px] text-[var(--ink-muted)]">
                    Snapshot truncated by provider.
                  </p>
                ) : null}

                {matchedEntry?.fullResult || matchedEntry?.resultPreview ? (
                  <FinalAnswerPane
                    markdown={matchedEntry.fullResult ?? matchedEntry.resultPreview}
                    emptyLabel=""
                    projectRoot={projectRoot}
                    onOpenImage={handleOpenImage}
                  />
                ) : null}
              </div>
            ) : activeTab === "tools" ? (
              nativeToolCalls.length === 0 ? (
                <div className="rounded-xl bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                  No tool calls yet.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {nativeToolCalls.map((call) => (
                    <NativeToolCallRow key={call.key} name={call.name} input={call.input} />
                  ))}
                </div>
              )
            ) : (
              <FinalAnswerPane
                markdown={nativeFinalAnswer}
                emptyLabel="No final answer yet."
                projectRoot={projectRoot}
                onOpenImage={handleOpenImage}
              />
            )}
          </>
        )}
      </div>

      {target.origin === "app_owned" && target.childThreadId !== null ? (
        <footer className="shrink-0 space-y-1.5 bg-[var(--surface-canvas)] px-3 pt-1.5 pb-3">
          {steerError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-[11px] text-[var(--status-failed)]"
            >
              <span className="truncate">{steerError}</span>
              <button
                type="button"
                aria-label="Dismiss child composer error"
                onClick={() => setSteerError(null)}
                className="cursor-pointer rounded-md p-0.5 text-[var(--status-failed)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : null}

          <div className="rounded-xl border border-[var(--hairline-composer)] bg-[var(--surface-panel)] shadow-[var(--shadow-composer)] focus-within:border-[var(--hairline-focus)]">
            <textarea
              rows={2}
              value={steerText}
              onChange={(event) => updateSteerDraft(event.target.value)}
              onKeyDown={handleSteerKeyDown}
              aria-label="Direct steer or follow-up message"
              placeholder={
                childActiveRun !== null
                  ? "Enter queues · Ctrl+Enter steers child"
                  : "Send follow-up to child agent..."
              }
              className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-xs leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2">
              <span className="font-mono text-[10px] text-[var(--ink-muted)]">
                {childActiveRun !== null
                  ? "Enter queues · Ctrl+Enter steers"
                  : "Enter sends follow-up"}
              </span>
              <div className="flex items-center gap-1.5">
                {childActiveRun !== null ? (
                  <>
                    <button
                      type="button"
                      disabled={steerText.trim().length === 0 || sendingSteer}
                      onClick={() => void submitChildMessage("steer")}
                      aria-label="Steer child agent (Ctrl+Enter)"
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-2.5 text-[11px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-35"
                    >
                      <CornerDownRight className="h-3 w-3" />
                      Steer
                    </button>
                    <button
                      type="button"
                      disabled={steerText.trim().length === 0 || sendingSteer}
                      onClick={() => void submitChildMessage("queue")}
                      aria-label="Queue message for child agent (Enter)"
                      className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full bg-[var(--ink-primary)] text-[var(--surface-rail)] shadow-[var(--shadow-cta)] hover:opacity-90 disabled:opacity-35"
                    >
                      <ListPlus className="h-3.5 w-3.5" />
                      <span className="sr-only">Queue</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={steerText.trim().length === 0 || sendingSteer}
                    onClick={() => void submitChildMessage("send")}
                    aria-label="Send message to child agent"
                    className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full bg-[var(--ink-primary)] text-[var(--surface-rail)] shadow-[var(--shadow-cta)] hover:opacity-90 disabled:opacity-35"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span className="sr-only">{sendingSteer ? "Sending..." : "Send"}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </footer>
      ) : null}
    </>
  );
}

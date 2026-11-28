import type {
  WireClaudeVilleFocusStatus,
  WireOrchestrationV2NativeChildStep,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
  WireSubagentTokenUsage,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  FileCode2,
  History,
  Layers,
  ListPlus,
  MoreHorizontal,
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
  extractHtmlRenderMeta,
  extractSentMessage,
  formatCompactTokens,
  formatRelativeAge,
  newClientId,
  resolveComposerSendIntent,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectFleetAgentsForThread, type FleetAgentEntry } from "../state/fleetReducer.ts";
import {
  formatCompactModelEffort,
  resolveFirstOperatorPendingRequestId,
} from "../state/subagentDetails.ts";
import { describeAgentStatus, type AgentStatusTone } from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectPendingOperatorActions,
  selectStickyTodoPlan,
} from "../state/threadSync.ts";
import { useFollowBottom } from "../state/useFollowBottom.ts";
import { HALF_TILE_BREAKPOINT_PX } from "../state/workspaceLayout.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { CommandRow } from "./CommandRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";

export interface LiveChildInspectorProps {
  readonly inspectorRef?: RefObject<HTMLElement | null> | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly backLabel?: string | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

type InspectorTab = "all" | "tools" | "final";

type InspectorDisplayEntry =
  | {
      readonly kind: "row";
      readonly key: string;
      readonly row: WireOrchestrationV2ProjectedTurnItem;
      readonly index: number;
    }
  | {
      readonly kind: "tool_group";
      readonly key: string;
      readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
    };

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const CV_FEEDBACK_DURATION_MS = 2_400;
const BRIEF_COLLAPSE_CHAR_THRESHOLD = 300;
const BRIEF_COLLAPSE_LINE_THRESHOLD = 4;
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function resolveTotalTokens(usage: WireSubagentTokenUsage | null | undefined): number | null {
  if (!usage) return null;
  if (
    typeof usage.totalTokens === "number" &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens > 0
  ) {
    return usage.totalTokens;
  }
  const sum = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? sum : null;
}

function isGroupableCompletedToolRow(row: WireOrchestrationV2ProjectedTurnItem): boolean {
  const { item } = row;
  if (item.deferredWork !== undefined) return false;
  if (item.status !== "completed") return false;

  switch (item.type) {
    case "command_execution":
      return !item.outputIndicatesFailure && (item.exitCode === undefined || item.exitCode === 0);
    case "file_search":
    case "file_change":
    case "web_search":
      return true;
    case "dynamic_tool":
      return (
        extractHtmlRenderMeta(item.output) === null && extractSentMessage(item.output) === null
      );
    default:
      return false;
  }
}

function statusPillClasses(tone: AgentStatusTone): string {
  switch (tone) {
    case "working":
      return "bg-[var(--status-working-surface)] text-[var(--status-working)]";
    case "success":
      return "bg-[var(--status-success-surface)] text-[var(--status-success)]";
    case "needs_you":
      return "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]";
    case "input":
      return "bg-[var(--status-input-surface)] text-[var(--status-input)]";
    case "failed":
      return "bg-[var(--status-failed-surface)] text-[var(--status-failed)]";
    case "muted":
      return "bg-[var(--surface-subtle)] text-[var(--ink-muted)]";
  }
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

function resolveFileChipPath(rawPath: string, projectRoot: string | null): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("/") || !projectRoot) return trimmed;
  return `${projectRoot.replace(/\/+$/u, "")}/${trimmed.replace(/^\.\//u, "")}`;
}

function shortFileName(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

const DelegationBriefCard = memo(function DelegationBriefCard({
  text,
  updatedAt,
}: {
  readonly text: string;
  readonly updatedAt: string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-delegation-brief-card="true"
      className="overflow-hidden rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-message)]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--surface-hover)]"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="font-medium text-[var(--ink-secondary)]">
            {expanded ? "Brief · Hide full prompt" : "Brief · Show full prompt"}
          </span>
        </span>
        <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
          {formatRelativeAge(updatedAt)}
        </span>
      </button>

      {expanded ? (
        <div className="border-t border-[var(--hairline-subtle)] px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
          {text}
        </div>
      ) : (
        <p className="line-clamp-2 border-t border-[var(--hairline-subtle)]/50 px-3 py-1.5 text-xs text-[var(--ink-muted)]">
          {text}
        </p>
      )}
    </div>
  );
});

const InspectorToolGroupRow = memo(function InspectorToolGroupRow({
  fallbackThreadId,
  rows,
  projectRoot,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly fallbackThreadId: string;
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly projectRoot: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div data-inspector-tool-group="true">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">Ran {rows.length} actions</span>
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
        )}
      </button>

      {expanded ? (
        <div className="mt-1 ml-2 space-y-1 border-l border-[var(--hairline-subtle)] pl-2.5">
          {rows.map((row) => (
            <CommandRow
              key={`${row.sourceThreadId}:${row.sourceItemId}`}
              threadId={row.sourceThreadId || row.item.threadId || fallbackThreadId}
              sourceThreadId={row.sourceThreadId}
              item={row.item}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
});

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
        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-[var(--ink-secondary)]">
          {name}
        </span>
      </button>
      {expanded ? (
        <div className="border-t border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2">
          <pre className="max-h-56 overflow-x-hidden overflow-y-auto rounded-md bg-[var(--surface-code)] p-2 font-mono text-2xs break-words whitespace-pre-wrap text-[var(--ink-secondary)]">
            {input || "(no input)"}
          </pre>
        </div>
      ) : null}
    </div>
  );
});

const FinalAnswerPane = memo(function FinalAnswerPane({
  headingLabel,
  markdown,
  emptyLabel,
  projectRoot,
  onOpenImage,
}: {
  readonly headingLabel: string;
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
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 pb-1.5 text-2xs">
        <span className="font-medium text-[var(--ink-secondary)]">{headingLabel}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`Copy ${headingLabel.toLowerCase()}`}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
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
  backLabel,
  onOpenImage,
  onForwardedShortcut,
}: LiveChildInspectorProps) {
  const target = useCockpitStore((state) => state.inspectedChild.target);
  const pendingSiblingFocusRef = useRef(false);

  if (target === null) {
    return null;
  }

  return (
    <LiveChildInspectorBody
      key={target.subagentId}
      inspectorRef={inspectorRef}
      pendingSiblingFocusRef={pendingSiblingFocusRef}
      showNavToggle={showNavToggle}
      onOpenNav={onOpenNav}
      onBack={onBack}
      backLabel={backLabel}
      onOpenImage={onOpenImage}
      onForwardedShortcut={onForwardedShortcut}
    />
  );
}

function LiveChildInspectorBody({
  inspectorRef,
  pendingSiblingFocusRef,
  showNavToggle,
  onOpenNav,
  onBack,
  backLabel,
  onOpenImage,
  onForwardedShortcut,
}: LiveChildInspectorProps & {
  readonly pendingSiblingFocusRef: RefObject<boolean>;
}) {
  const inspectedChild = useCockpitStore((state) => state.inspectedChild);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsByThreadId = useCockpitStore((state) => state.threadSubagentsByThreadId);
  const activeThread = useCockpitStore((state) => state.activeThread);
  const shell = useCockpitStore((state) => state.shell);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const pinnedCompareKeysByThreadId = useCockpitStore((state) => state.pinnedCompareKeysByThreadId);
  const inspectorSteerDraftsByChildKey = useCockpitStore(
    (state) => state.inspectorSteerDraftsByChildKey,
  );

  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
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
  const [planExpanded, setPlanExpanded] = useState(false);
  const [workingSetExpanded, setWorkingSetExpanded] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [sendingSteer, setSendingSteer] = useState(false);
  const [steerError, setSteerError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [cvBusy, setCvBusy] = useState(false);
  const [cvFeedback, setCvFeedback] = useState<string | null>(null);

  const cvTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moreMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const moreMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuListRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const target = inspectedChild.target;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores focus to inspector container after j/k or sibling switch remounts body
  useEffect(() => {
    if (!pendingSiblingFocusRef.current) return;
    pendingSiblingFocusRef.current = false;
    inspectorRef?.current?.focus();
  }, [inspectorRef, pendingSiblingFocusRef]);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending feedback timer on unmount
  useEffect(() => {
    return () => {
      if (cvTimerRef.current !== null) {
        clearTimeout(cvTimerRef.current);
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the header More menu on outside pointerdown or Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node && moreMenuContainerRef.current?.contains(node)) return;
      setMoreMenuOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMoreMenuOpen(false);
        moreMenuTriggerRef.current?.focus();
      }
    };
    globalThis.document?.addEventListener("pointerdown", handlePointerDown);
    globalThis.document?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.document?.removeEventListener("pointerdown", handlePointerDown);
      globalThis.document?.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreMenuOpen]);

  const owningThreadId = target?.owningThreadId ?? null;
  const owningProjection =
    owningThreadId !== null && activeThread.threadId === owningThreadId
      ? activeThread.projection
      : null;
  const owningSummaries =
    owningThreadId !== null
      ? (threadSubagentsByThreadId[owningThreadId]?.entries ?? EMPTY_SUMMARIES)
      : EMPTY_SUMMARIES;

  const siblingEntries = useMemo<ReadonlyArray<FleetAgentEntry>>(() => {
    if (owningThreadId === null) return [];
    return selectFleetAgentsForThread({
      threadId: owningThreadId,
      telemetryByKey: subagentTelemetryByKey,
      summaries: owningSummaries,
      projection: owningProjection,
    });
  }, [owningProjection, owningSummaries, owningThreadId, subagentTelemetryByKey]);

  const currentSiblingIndex = useMemo(() => {
    if (target === null) return -1;
    return siblingEntries.findIndex(
      (entry) =>
        entry.key === target.key ||
        entry.subagentId === target.subagentId ||
        (target.childThreadId !== null && entry.childThreadId === target.childThreadId),
    );
  }, [siblingEntries, target]);

  const matchedEntry =
    currentSiblingIndex >= 0 ? (siblingEntries[currentSiblingIndex] ?? null) : null;

  const childProjection = inspectedChild.activeThread.projection;
  const visibleRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> =
    childProjection?.visibleTurnItems ?? [];
  const nativeSteps: ReadonlyArray<WireOrchestrationV2NativeChildStep> =
    inspectedChild.nativeWork?.steps ?? [];

  const lastVisibleRow = visibleRows.at(-1);
  const lastRowTextLen =
    lastVisibleRow?.item.type === "assistant_message" || lastVisibleRow?.item.type === "reasoning"
      ? lastVisibleRow.item.text.length
      : 0;
  const isNativeSnapshotMode =
    target !== null && target.origin === "provider_native" && target.childThreadId === null;
  const contentSignature = isNativeSnapshotMode
    ? `native:${activeTab}:${nativeSteps.length}:${inspectedChild.nativeRefreshedAtMs ?? 0}`
    : `live:${activeTab}:${visibleRows.length}:${lastVisibleRow?.sourceItemId ?? ""}:${lastVisibleRow?.item.updatedAt ?? ""}:${lastRowTextLen}:${childProjection?.updatedAt ?? ""}`;

  const {
    scrollerRef,
    contentRef,
    showJumpLatest,
    handleScroll,
    jumpToLatest,
    preserveAnchorAcrossPrepend,
  } = useFollowBottom({
    scopeKey: `${target?.key ?? "none"}:${activeTab}`,
    contentSignature,
    ready: isNativeSnapshotMode ? true : childProjection !== null,
  });

  const displayEntries = useMemo<ReadonlyArray<InspectorDisplayEntry>>(() => {
    const grouped: InspectorDisplayEntry[] = [];
    let toolRun: WireOrchestrationV2ProjectedTurnItem[] = [];

    const flushToolRun = () => {
      if (toolRun.length === 0) return;
      if (toolRun.length === 1) {
        const only = toolRun[0]!;
        grouped.push({
          kind: "row",
          key: `${only.sourceThreadId}:${only.sourceItemId}`,
          row: only,
          index: -1,
        });
      } else {
        const first = toolRun[0]!;
        grouped.push({
          kind: "tool_group",
          key: `tool-group:${first.sourceThreadId}:${first.sourceItemId}`,
          rows: toolRun,
        });
      }
      toolRun = [];
    };

    for (let index = 0; index < visibleRows.length; index += 1) {
      const row = visibleRows[index]!;
      if (isGroupableCompletedToolRow(row)) {
        toolRun.push(row);
        continue;
      }
      flushToolRun();
      grouped.push({
        kind: "row",
        key: `${row.sourceThreadId}:${row.sourceItemId}`,
        row,
        index,
      });
    }
    flushToolRun();
    return grouped;
  }, [visibleRows]);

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
  const childActiveRun = selectActiveRun(childProjection);
  const childPendingActions = selectPendingOperatorActions(childProjection);
  const childShell =
    target.childThreadId !== null ? (shell.threadsById[target.childThreadId] ?? null) : null;
  const childShellPendingRequest = childShell?.pendingRuntimeRequest ?? null;
  const status = matchedEntry ? describeAgentStatus(matchedEntry, childShell) : null;

  const isActive = status ? status.isActive : childActiveRun !== null;
  const hasChildShellOperatorRequest =
    childShellPendingRequest !== null &&
    childShellPendingRequest.kind !== "user_input" &&
    (childShell?.pendingOperatorActionCount === undefined ||
      childShell.pendingOperatorActionCount > 0);
  const hasPendingAttention =
    childPendingActions.length > 0 ||
    status?.needsOperatorAttention === true ||
    (matchedEntry === null && hasChildShellOperatorRequest);

  const firstPendingRequestId: string | null = (() => {
    for (const action of childPendingActions) {
      if (action.kind !== "secret" && action.requestId) {
        return action.requestId;
      }
    }
    if (matchedEntry !== null) {
      const resolved = resolveFirstOperatorPendingRequestId(matchedEntry, shell.threadsById);
      if (resolved !== null) return resolved;
    }
    if (childShellPendingRequest?.id) {
      return childShellPendingRequest.id;
    }
    for (const action of childPendingActions) {
      if (action.kind === "secret" && action.turnItemId) {
        return action.turnItemId;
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
  const headerDotColorVar =
    status?.dotColorVar ??
    (hasPendingAttention
      ? "var(--status-needs-you)"
      : isActive
        ? "var(--status-working)"
        : "var(--status-success)");
  const headerStatusActive = status
    ? status.isActive && !status.needsOperatorAttention
    : isActive && !hasPendingAttention;
  const headerDimmed = status ? status.isTerminal : !isActive;
  const modelEffort = formatCompactModelEffort(
    matchedEntry?.model ?? childProjection?.thread.modelSelection.model,
    matchedEntry?.effort,
    true,
  );
  const title = matchedEntry?.title ?? childProjection?.thread.title ?? target.subagentId;
  const startedAtMs =
    matchedEntry?.startedAtMs ??
    (childProjection ? Date.parse(childProjection.thread.createdAt) : mountedAtMs);
  const effectiveCompletedAtMs =
    matchedEntry?.completedAtMs ??
    (!isActive && matchedEntry && matchedEntry.updatedAtMs > 0 ? matchedEntry.updatedAtMs : null);
  const totalTokens = resolveTotalTokens(matchedEntry?.tokenUsage);
  const pinnedKeys = pinnedCompareKeysByThreadId[target.owningThreadId] ?? EMPTY_STRINGS;
  const isPinned = pinnedKeys.includes(target.key);

  const showBackButton = onBack !== undefined || (isHalfTileViewport && halfTileMode === "inspect");
  const handleBack = onBack ?? (() => setHalfTileMode("orchestrate"));
  const resolvedBackLabel = backLabel ?? "Fleet";
  const shouldShowNavToggle =
    showNavToggle ?? (onOpenNav !== undefined || showBackButton || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));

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

  const toolTabCount = isNativeSnapshotMode ? nativeToolCalls.length : toolRows.length;
  const effectiveToolCount = Math.max(matchedEntry?.toolCount ?? 0, toolTabCount);

  const phasePill: { readonly label: string; readonly tone: AgentStatusTone } = (() => {
    if (status !== null) {
      switch (status.kind) {
        case "needs_you":
          return { label: "Needs You", tone: status.tone };
        case "done":
          return { label: "Completed", tone: "success" };
        case "failed":
          return { label: "Failed", tone: "failed" };
        case "stopped":
          return { label: "Stopped", tone: "muted" };
        case "interrupted":
          return { label: "Interrupted", tone: "muted" };
        case "tool":
          return {
            label: status.label === "Working" ? "Running tool" : status.label,
            tone: status.tone,
          };
        default:
          return { label: status.label, tone: status.tone };
      }
    }
    if (hasPendingAttention) return { label: "Needs You", tone: "needs_you" };
    if (childActiveRun !== null) return { label: "Thinking", tone: "working" };
    return { label: "Completed", tone: "success" };
  })();

  const stickyTodo = selectStickyTodoPlan(childProjection);
  const pinnedPlan: {
    readonly completed: number;
    readonly total: number;
    readonly currentStep: string | null;
    readonly steps: ReadonlyArray<{
      readonly id: string;
      readonly text: string;
      readonly status: WireOrchestrationV2PlanStep["status"];
    }>;
  } | null = (() => {
    if (stickyTodo !== null) {
      return {
        completed: stickyTodo.completed + stickyTodo.skipped,
        total: stickyTodo.total,
        currentStep: stickyTodo.currentStep,
        steps: stickyTodo.steps.map((step) => ({
          id: step.id,
          text: step.text,
          status: step.status,
        })),
      };
    }
    if (matchedEntry?.planProgress) {
      const progress = matchedEntry.planProgress;
      return {
        completed: progress.completed,
        total: progress.total,
        currentStep: progress.currentStep,
        steps: (progress.steps ?? []).map((step, idx) => ({
          id: `${idx}:${step.text}`,
          text: step.text,
          status: step.status,
        })),
      };
    }
    return null;
  })();

  const workingSet = matchedEntry?.workingSet ?? [];

  const switchToSibling = (entry: FleetAgentEntry) => {
    pendingSiblingFocusRef.current = true;
    inspectSubagent({
      key: entry.key,
      owningThreadId: entry.owningThreadId,
      subagentId: entry.subagentId,
      childThreadId: entry.childThreadId,
      origin: entry.origin,
    });
  };

  const stepSibling = (delta: -1 | 1) => {
    if (siblingEntries.length < 2) return;
    const baseIndex = currentSiblingIndex >= 0 ? currentSiblingIndex : 0;
    const next =
      siblingEntries[(baseIndex + delta + siblingEntries.length) % siblingEntries.length];
    if (next) switchToSibling(next);
  };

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

  const handleCopySubagentId = () => {
    void globalThis.navigator?.clipboard?.writeText(target.subagentId).then(() => {
      showCvFeedback("Copied ID");
    });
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

  const handleMoreMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      moreMenuListRef.current?.querySelectorAll<HTMLButtonElement>(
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

  const handleAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isEditableElement(event.target)) return;
    if (event.target instanceof Element && event.target.closest('[role="menu"]') !== null) return;
    if (siblingEntries.length < 2) return;

    if (event.key === "j") {
      event.preventDefault();
      stepSibling(1);
    } else if (event.key === "k") {
      event.preventDefault();
      stepSibling(-1);
    }
  };

  const finalTabLabel = isActive ? "Latest message" : "Result";
  const tabs: ReadonlyArray<{ readonly id: InspectorTab; readonly label: string }> = [
    { id: "all", label: "All" },
    { id: "tools", label: "Tools" },
    { id: "final", label: finalTabLabel },
  ];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = tabs[nextIndex];
    if (!next) return;
    setActiveTab(next.id);
    tabRefs.current[nextIndex]?.focus();
  };

  const canDirectSteer = target.origin === "app_owned" && target.childThreadId !== null;
  const planPercent =
    pinnedPlan && pinnedPlan.total > 0
      ? Math.min(100, Math.max(0, Math.round((pinnedPlan.completed / pinnedPlan.total) * 100)))
      : 0;

  return (
    <aside
      ref={inspectorRef}
      tabIndex={-1}
      aria-label="Live child inspector"
      onKeyDown={handleAsideKeyDown}
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] focus:outline-none"
    >
      {/* Row 1: 44px topbar with Nav/Back, ProviderIcon, full-width title, and compact actions */}
      <header className="shrink-0 bg-[var(--surface-canvas)]">
        <div className="flex h-[var(--topbar-height)] items-center justify-between gap-1.5 border-b border-[var(--hairline-subtle)]/60 px-3">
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
                aria-label={`Back to ${resolvedBackLabel}`}
                onClick={handleBack}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{resolvedBackLabel}</span>
              </button>
            ) : null}
            <AgentPortrait
              provider={provider}
              model={matchedEntry?.model ?? childProjection?.thread.modelSelection.model}
              effort={matchedEntry?.effort}
              threadId={target.childThreadId ?? target.owningThreadId}
              nativeSessionId={matchedEntry?.nativeSessionId}
              subagentId={target.subagentId}
              size={28}
              fallbackIconSize={15}
              framed={true}
              dimmed={headerDimmed}
              statusDotColorVar={headerDotColorVar}
              statusActive={headerStatusActive}
              statusRingClass="ring-[var(--surface-canvas)]"
            />
            <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--ink-primary)]">
              {title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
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

            <div ref={moreMenuContainerRef} className="relative shrink-0">
              <button
                ref={moreMenuTriggerRef}
                type="button"
                aria-label="Inspector actions"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((prev) => !prev)}
                className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
                  moreMenuOpen
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
                }`}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>

              {moreMenuOpen ? (
                <div
                  ref={moreMenuListRef}
                  role="menu"
                  aria-label="Subagent actions"
                  onKeyDown={handleMoreMenuKeyDown}
                  className="absolute top-full right-0 z-30 mt-1 min-w-[188px] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
                >
                  {target.childThreadId !== null ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        selectThread(target.childThreadId!);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)]"
                    >
                      <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                      <span>Open as full thread</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={cvBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleFocusClaudeVille();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] disabled:opacity-50"
                  >
                    <ExternalLink className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                    <span>Open in ClaudeVille</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleCopySubagentId();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)]"
                  >
                    <Copy className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                    <span>Copy subagent ID</span>
                  </button>
                </div>
              ) : null}
            </div>

            <button
              type="button"
              aria-label="Close inspector"
              onClick={() => inspectSubagent(null)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Row 2: Telemetry strip with accurate status pill + model + elapsed + tokens + tools */}
        <div
          data-inspector-telemetry-strip="true"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-panel)]/40 px-3 py-1.5 font-mono text-2xs text-[var(--ink-muted)]"
        >
          <span
            data-inspector-status-pill="true"
            className={`inline-flex shrink-0 items-center rounded-[var(--radius-chip)] px-1.5 py-0.5 font-medium ${statusPillClasses(phasePill.tone)}`}
          >
            {phasePill.label}
          </span>

          {isNativeSnapshotMode ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[var(--ink-secondary)]">
              <span>Snapshot</span>
              {inspectedChild.nativeLoading ? (
                <span className="text-[var(--ink-muted)]">· refreshing...</span>
              ) : inspectedChild.nativeRefreshedAtMs !== null ? (
                <span className="tabular-nums text-[var(--ink-muted)]">
                  · {formatRelativeAge(inspectedChild.nativeRefreshedAtMs)}
                </span>
              ) : null}
              <button
                type="button"
                disabled={inspectedChild.nativeLoading}
                aria-label="Refresh native child snapshot"
                onClick={() => void refreshNativeChildWork().catch(() => undefined)}
                className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Refresh</span>
              </button>
            </span>
          ) : null}

          {modelEffort ? <span className="truncate">{modelEffort}</span> : null}

          <ElapsedTimer
            startedAtMs={startedAtMs}
            completedAtMs={effectiveCompletedAtMs}
            format={isActive ? "detailed" : "compact"}
            className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
          />

          {totalTokens !== null ? (
            <span className="tabular-nums shrink-0">{formatCompactTokens(totalTokens)} tok</span>
          ) : null}

          {effectiveToolCount > 0 ? (
            <span className="tabular-nums shrink-0">
              {effectiveToolCount} {effectiveToolCount === 1 ? "tool" : "tools"}
            </span>
          ) : null}

          {cvFeedback ? (
            <span role="status" className="shrink-0 text-[var(--ink-secondary)]">
              · {cvFeedback}
            </span>
          ) : null}
        </div>

        {/* Row 3: Compact Sibling Switcher when thread has >= 2 subagents */}
        {siblingEntries.length >= 2 ? (
          <div
            data-inspector-sibling-switcher="true"
            className="flex items-center gap-1 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-2 py-1"
          >
            <button
              type="button"
              aria-label="Previous subagent"
              onClick={() => stepSibling(-1)}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              {currentSiblingIndex >= 0 ? currentSiblingIndex + 1 : 1}/{siblingEntries.length}
            </span>
            <button
              type="button"
              aria-label="Next subagent"
              onClick={() => stepSibling(1)}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>

            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-0.5">
              {siblingEntries.map((sibling) => {
                const isCurrent =
                  sibling.key === target.key || sibling.subagentId === target.subagentId;
                const siblingShell =
                  sibling.childThreadId !== null
                    ? (shell.threadsById[sibling.childThreadId] ?? null)
                    : null;
                const siblingStatus = describeAgentStatus(sibling, siblingShell);
                return (
                  <button
                    key={sibling.key}
                    type="button"
                    aria-current={isCurrent ? "true" : undefined}
                    data-sibling-key={sibling.key}
                    onClick={() => switchToSibling(sibling)}
                    className={`inline-flex max-w-[144px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-2xs ${
                      isCurrent
                        ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                    }`}
                  >
                    <AgentPortrait
                      provider={sibling.providerDriver || sibling.providerInstanceId}
                      model={sibling.model}
                      effort={sibling.effort}
                      threadId={sibling.childThreadId ?? sibling.owningThreadId}
                      nativeSessionId={sibling.nativeSessionId}
                      subagentId={sibling.subagentId}
                      size={18}
                      fallbackIconSize={11}
                      framed={true}
                      dimmed={siblingStatus.isTerminal}
                      statusDotColorVar={siblingStatus.dotColorVar}
                      statusActive={siblingStatus.isActive && !siblingStatus.needsOperatorAttention}
                      statusRingClass={
                        isCurrent ? "ring-[var(--surface-active)]" : "ring-[var(--surface-canvas)]"
                      }
                    />
                    <span className="truncate">{sibling.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </header>

      {stopError ? (
        <div
          role="alert"
          className="shrink-0 bg-[var(--status-failed-surface)] px-3 py-1 text-2xs text-[var(--status-failed)]"
        >
          {stopError}
        </div>
      ) : null}

      {/* Tabs: All | Tools (N) | Result / Latest message */}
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
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-2xs font-medium ${
                  selected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                <span>{tab.label}</span>
                {tab.id === "tools" ? (
                  <span className="tabular-nums font-mono text-2xs opacity-75">{toolTabCount}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Pinned Child Plan bar */}
      {pinnedPlan !== null ? (
        <div
          data-inspector-plan-bar="true"
          className="shrink-0 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-panel)]/50 px-3 py-1.5"
        >
          {pinnedPlan.steps.length > 0 ? (
            <button
              type="button"
              aria-expanded={planExpanded}
              onClick={() => setPlanExpanded((prev) => !prev)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md text-left text-2xs hover:text-[var(--ink-primary)]"
            >
              {planExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
              )}
              <div className="h-[2px] w-12 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
                <div
                  className="h-full rounded-full bg-[var(--status-working)]"
                  style={{ width: `${planPercent}%` }}
                />
              </div>
              <span className="tabular-nums shrink-0 font-mono font-medium text-[var(--ink-primary)]">
                {pinnedPlan.completed}/{pinnedPlan.total}
              </span>
              {pinnedPlan.currentStep ? (
                <span className="min-w-0 flex-1 truncate text-[var(--ink-secondary)]">
                  · {pinnedPlan.currentStep}
                </span>
              ) : null}
            </button>
          ) : (
            <div className="flex items-center gap-2 text-2xs">
              <div className="h-[2px] w-12 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
                <div
                  className="h-full rounded-full bg-[var(--status-working)]"
                  style={{ width: `${planPercent}%` }}
                />
              </div>
              <span className="tabular-nums shrink-0 font-mono font-medium text-[var(--ink-primary)]">
                {pinnedPlan.completed}/{pinnedPlan.total}
              </span>
              {pinnedPlan.currentStep ? (
                <span className="min-w-0 flex-1 truncate text-[var(--ink-secondary)]">
                  · {pinnedPlan.currentStep}
                </span>
              ) : null}
            </div>
          )}

          {planExpanded && pinnedPlan.steps.length > 0 ? (
            <ul className="mt-1.5 space-y-1 border-t border-[var(--hairline-subtle)] pt-1.5 text-2xs">
              {pinnedPlan.steps.map((step) => (
                <li key={step.id} className="flex items-start gap-1.5">
                  <PlanStepIcon status={step.status} className="mt-0.5" />
                  <span
                    className={
                      step.status === "completed"
                        ? "text-[var(--ink-muted)] line-through"
                        : step.status === "running"
                          ? "font-medium text-[var(--ink-primary)]"
                          : step.status === "failed"
                            ? "text-[var(--status-failed)]"
                            : "text-[var(--ink-secondary)]"
                    }
                  >
                    {step.text}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Collapsible Working Set Strip */}
      {workingSet.length > 0 ? (
        <div
          data-inspector-working-set="true"
          className="shrink-0 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-3 py-1"
        >
          <button
            type="button"
            aria-expanded={workingSetExpanded}
            onClick={() => setWorkingSetExpanded((prev) => !prev)}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-2xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            {workingSetExpanded ? (
              <ChevronDown className="h-3 w-3 shrink-0" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0" />
            )}
            <FileCode2 className="h-3 w-3 shrink-0" />
            <span className="tabular-nums font-medium">Working set ({workingSet.length})</span>
          </button>

          {workingSetExpanded ? (
            <div className="flex flex-wrap gap-1 pt-1 pb-1">
              {workingSet.map((entry) => (
                <button
                  key={`${entry.op}:${entry.path}:${entry.at}`}
                  type="button"
                  onClick={() => {
                    const editor = resolvePreferredEditor(availableEditors);
                    void openInEditor({
                      editor,
                      cwd: resolveFileChipPath(entry.path, projectRoot),
                      ...(projectRoot ? { projectRoot } : {}),
                    }).catch(() => undefined);
                  }}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <span className="shrink-0 text-[var(--ink-muted)]">{entry.op}</span>
                  <span className="truncate">{shortFileName(entry.path)}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Main scroll region wired to shared useFollowBottom + floating Jump to latest pill */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          data-inspector-scroller="true"
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3.5 py-3"
        >
          <div ref={contentRef} className="space-y-2.5">
            {status?.kind === "failed" && status.detail ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">{status.detail}</span>
              </div>
            ) : null}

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
                  className="shrink-0 cursor-pointer rounded-lg bg-[var(--status-needs-you)] px-2.5 py-1 text-2xs font-semibold text-[var(--surface-rail)] hover:opacity-90"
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
                      onClick={() =>
                        void preserveAnchorAcrossPrepend(() =>
                          loadInspectedChildOlderHistory(),
                        ).catch(() => undefined)
                      }
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--surface-subtle)] px-2.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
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
                      {displayEntries.map((entry) => {
                        if (entry.kind === "tool_group") {
                          return (
                            <InspectorToolGroupRow
                              key={entry.key}
                              fallbackThreadId={target.childThreadId || target.owningThreadId}
                              rows={entry.rows}
                              projectRoot={projectRoot}
                              onOpenImage={handleOpenImage}
                              onForwardedShortcut={onForwardedShortcut}
                            />
                          );
                        }

                        const { row, index } = entry;
                        const deferred = row.item.deferredWork;
                        const loadingDeferred =
                          deferred !== undefined &&
                          inspectedChild.activeThread.loadingDeferredWorkCursors[
                            deferred.cursor
                          ] === true;
                        const rowThreadId =
                          row.sourceThreadId ||
                          row.item.threadId ||
                          target.childThreadId ||
                          target.owningThreadId;
                        const isLongInitialBrief =
                          row.item.type === "user_message" &&
                          index === 0 &&
                          visibleRows.length > 1 &&
                          (row.item.text.length > BRIEF_COLLAPSE_CHAR_THRESHOLD ||
                            row.item.text.split("\n").length > BRIEF_COLLAPSE_LINE_THRESHOLD);

                        return (
                          <div key={entry.key} className="space-y-1.5">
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
                                  className="tabular-nums inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--surface-subtle)] px-2.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                                >
                                  <Layers className="h-3 w-3" />
                                  {loadingDeferred
                                    ? "Loading work steps..."
                                    : `Show ${deferred.itemCount} collapsed work steps`}
                                </button>
                              </div>
                            ) : null}

                            {row.item.type === "user_message" ? (
                              isLongInitialBrief ? (
                                <DelegationBriefCard
                                  text={row.item.text}
                                  updatedAt={row.item.updatedAt}
                                />
                              ) : (
                                <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-message)] px-3 py-2 text-xs">
                                  <div className="mb-1 flex items-center justify-between text-2xs text-[var(--ink-muted)]">
                                    <span className="font-medium text-[var(--ink-secondary)]">
                                      Prompt
                                    </span>
                                    <span className="tabular-nums font-mono">
                                      {formatRelativeAge(row.item.updatedAt)}
                                    </span>
                                  </div>
                                  <div className="leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
                                    {row.item.text}
                                  </div>
                                </div>
                              )
                            ) : row.item.type === "assistant_message" ? (
                              <div className="px-0.5 py-1">
                                <div className="mb-1 flex items-center justify-between text-2xs text-[var(--ink-muted)]">
                                  <span className="font-medium text-[var(--ink-muted)]">
                                    Assistant
                                  </span>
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
                    headingLabel={finalTabLabel}
                    markdown={latestAppAssistantText}
                    emptyLabel={isActive ? "No assistant output yet." : "No final answer yet."}
                    projectRoot={projectRoot}
                    onOpenImage={handleOpenImage}
                  />
                )}
              </>
            ) : (
              <>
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
                                inspectedChild.nativeWork?.prompt ||
                                matchedEntry?.promptPreview ||
                                ""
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
                          <div className="flex items-center justify-between gap-2 text-2xs text-[var(--ink-muted)]">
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
                                <NativeToolCallRow
                                  key={call.key}
                                  name={call.name}
                                  input={call.input}
                                />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))
                    )}

                    {inspectedChild.nativeWork?.truncated ? (
                      <p className="font-mono text-2xs text-[var(--ink-muted)]">
                        Snapshot truncated by provider.
                      </p>
                    ) : null}

                    {matchedEntry?.fullResult || matchedEntry?.resultPreview ? (
                      <FinalAnswerPane
                        headingLabel={finalTabLabel}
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
                    headingLabel={finalTabLabel}
                    markdown={nativeFinalAnswer}
                    emptyLabel={isActive ? "No assistant output yet." : "No final answer yet."}
                    projectRoot={projectRoot}
                    onOpenImage={handleOpenImage}
                  />
                )}
              </>
            )}
          </div>
        </div>

        {showJumpLatest ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <button
              type="button"
              onClick={jumpToLatest}
              className="pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-popover)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] shadow-[var(--shadow-popover)] hover:bg-[var(--surface-elevated)]"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              Jump to latest
            </button>
          </div>
        ) : null}
      </div>

      {canDirectSteer ? (
        <footer className="shrink-0 space-y-1.5 bg-[var(--surface-canvas)] px-3 pt-1.5 pb-3">
          {steerError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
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
              className="block w-full min-w-0 resize-none overflow-x-hidden overflow-y-auto bg-transparent px-3 pt-2.5 pb-1.5 text-xs leading-relaxed break-words text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2">
              <span className="font-mono text-2xs text-[var(--ink-muted)]">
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
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-2.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-35"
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
      ) : (
        <footer
          data-inspector-readonly-footer="true"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-3 py-2 text-2xs text-[var(--ink-muted)]"
        >
          <span className="min-w-0 truncate">
            Provider-native subagent · managed by parent session (read-only)
          </span>
          {isNativeSnapshotMode ? (
            <button
              type="button"
              disabled={inspectedChild.nativeLoading}
              onClick={() => void refreshNativeChildWork().catch(() => undefined)}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh snapshot
            </button>
          ) : null}
        </footer>
      )}
    </aside>
  );
}

import { usePinnedSeatKeys } from "../state/usePinnedSeatKeys.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { reviewFleetAgent } from "../state/attentionInbox.ts";
import type {
  WireClaudeVilleFocusStatus,
  WireDelegatedStructuredResult,
  WireSubagentWorkingSetEntry,
  WireOrchestrationV2NativeChildStep,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownRight,
  FileCode2,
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
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { copyWithFeedback, useCopyFeedback, useTimedFeedback } from "./useTimedFeedback.ts";
import { useT } from "../i18n/index.ts";
import type { ContextMenuItem } from "../state/contextMenu.ts";
import { OverflowMenuButton } from "./OverflowMenuButton.tsx";

import "../styles/cyber-hud.css";
import "../styles/hud-rail.css";

import { beginDraftSubmission, endDraftSubmission } from "../state/boardFeedbackContext.ts";
import {
  BoardFeedbackRoutingContext,
  buildChildSteerBoardRouting,
} from "../state/boardFeedbackRouting.ts";
import {
  formatCompactTokens,
  formatRelativeAge,
  IS_MAC,
  type ComposerSendIntent,
  buildMessageDispatch,
  resolveComposerSendIntent,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
  isImeKeyEvent,
  isImeOrEditableKeyEvent,
} from "../state/cockpitHelpers.ts";
import { activeMessageAction, deliveryReceipt, stopStatus } from "../state/composerDispatch.ts";
import { useCockpitStore, type AttentionScrollRestore } from "../state/cockpitStore.ts";
import {
  ChildForceStopConfirmationRequiredError,
  confirmChildForceStop,
} from "../state/store/subagentsSlice.ts";
import { useSharedClock } from "../state/elapsedTimer.ts";
import { findFleetTask, selectThreadFleet, type FleetAgentEntry } from "../state/fleetReducer.ts";
import { parseWorkspaceDiffStat } from "../state/neuralTape.ts";
import { resolveProviderIdentityKey } from "../state/providerOptions.ts";
import {
  formatCompactModelEffort,
  resolveFirstOperatorPendingRequestId,
} from "../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  describeAgentStatus,
  type AgentStatusTone,
  formatPausedReason,
  labelForClaudeVilleStatus,
  resolveTotalTokens,
} from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectPendingOperatorActions,
  selectStickyTodoPlan,
} from "../state/threadSync.ts";
import { formatSeatWaitState, resolveSeatWaitState } from "../state/seatWaitState.ts";
import { useIsHalfTileViewport } from "../state/useElementSize.ts";
import { useFollowBottom } from "../state/useFollowBottom.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { CommandRow } from "./CommandRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { PausedTaskContinue, TurnProgress } from "./PausedTaskContinue.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";
import { DiffTapeBar, NeuralTapeSpark } from "./synaptic/SynapticMeters.tsx";
import { groupToolRuns, useToolExpansion } from "./toolRowGrouping.ts";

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

const CV_FEEDBACK_DURATION_MS = 2_400;
const BRIEF_COLLAPSE_CHAR_THRESHOLD = 300;
const BRIEF_COLLAPSE_LINE_THRESHOLD = 4;
/** Flatline readings refresh on this coarse tick while the seat runs. */
const SEAT_CLOCK_TICK_MS = 15_000;
const WORKING_SET_TAIL = 3;
const OP_GLYPH: Readonly<Record<WireSubagentWorkingSetEntry["op"], string>> = {
  read: "R",
  edit: "E",
  write: "W",
  exec: "X",
  search: "S",
};
const NOOP_OPEN_IMAGE = (_images: ReadonlyArray<LightboxImage>, _index: number) => undefined;
const SEND_CTA_CLASS =
  "inline-flex h-7 min-w-7 gap-1 px-2 cursor-pointer items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:bg-[var(--surface-active)] disabled:text-[var(--ink-muted)] disabled:shadow-none";

const TOOL_ITEM_TYPES = new Set<WireOrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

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

const RelativeAge = memo(function RelativeAge({
  timestamp,
}: {
  readonly timestamp: string | number | null | undefined;
}) {
  const nowMs = useSharedClock(true, 60_000);
  return <>{formatRelativeAge(timestamp, nowMs)}</>;
});

const DelegationBriefCard = memo(function DelegationBriefCard({
  text,
  updatedAt,
}: {
  readonly text: string;
  readonly updatedAt: string;
}) {
  const t = useT("fleet");
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-delegation-brief-card="true"
      className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-message)]"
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
            {expanded ? t("Brief · Hide full prompt") : t("Brief · Show full prompt")}
          </span>
        </span>
        <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
          <RelativeAge timestamp={updatedAt} />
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
  onExpandedChange,
  rows,
  projectRoot,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly fallbackThreadId: string;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly projectRoot: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const t = useT("fleet");
  const [expanded, setExpanded] = useState(false);

  return (
    <div data-inspector-tool-group="true">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          onExpandedChange(!expanded);
          setExpanded(!expanded);
        }}
        className="flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-left text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">
          {t("Ran {count} actions", { count: rows.length })}
        </span>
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
  const t = useT("fleet");
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]">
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
          <pre className="max-h-56 overflow-x-hidden overflow-y-auto rounded-[var(--radius-control)] bg-[var(--surface-code)] p-2 font-mono text-2xs break-words whitespace-pre-wrap text-[var(--ink-secondary)]">
            {input || t("(no input)")}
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
  threadId,
  messageId,
  allowLocalMedia,
  projectRoot,
  onOpenImage,
}: {
  readonly headingLabel: string;
  readonly markdown: string | null;
  readonly emptyLabel: string;
  readonly threadId?: string | null | undefined;
  readonly messageId?: string | undefined;
  readonly allowLocalMedia?: boolean | undefined;
  readonly projectRoot: string | null;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("fleet");
  const { copied, copy } = useCopyFeedback(1_600);

  if (!markdown || markdown.trim().length === 0) {
    return (
      <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 pb-1.5 text-2xs">
        <span className="font-medium text-[var(--ink-secondary)]">{headingLabel}</span>
        <button
          type="button"
          onClick={() => copy(markdown)}
          aria-label={t("Copy {label}", { label: headingLabel.toLowerCase() })}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? t("Copied") : t("Copy")}
        </button>
      </div>
      <MarkdownContent
        markdown={markdown}
        threadId={threadId ?? undefined}
        messageId={messageId}
        allowLocalMedia={allowLocalMedia}
        projectRoot={projectRoot}
        onOpenImage={onOpenImage}
      />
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
  const inFlightSendKeysRef = useRef(new Set<string>());
  const [sendingSteerKeys, setSendingSteerKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [steerErrorByKey, setSteerErrorByKey] = useState<Readonly<Record<string, string>>>({});
  const beginChildSend = useCallback((sendKey: string, draftKey: string): boolean => {
    if (inFlightSendKeysRef.current.has(sendKey)) return false;
    if (!beginDraftSubmission(draftKey)) return false;
    inFlightSendKeysRef.current.add(sendKey);
    setSendingSteerKeys(new Set(inFlightSendKeysRef.current));
    setSteerErrorByKey((prev) => {
      if (!(sendKey in prev)) return prev;
      const { [sendKey]: _removed, ...rest } = prev;
      return rest;
    });
    return true;
  }, []);
  const endChildSend = useCallback((sendKey: string, draftKey: string, error: string | null) => {
    inFlightSendKeysRef.current.delete(sendKey);
    endDraftSubmission(draftKey);
    setSendingSteerKeys(new Set(inFlightSendKeysRef.current));
    if (error !== null) {
      setSteerErrorByKey((prev) => ({ ...prev, [sendKey]: error }));
    }
  }, []);
  const clearChildSendError = useCallback((sendKey: string) => {
    setSteerErrorByKey((prev) => {
      if (!(sendKey in prev)) return prev;
      const { [sendKey]: _removed, ...rest } = prev;
      return rest;
    });
  }, []);
  const boardRoutingKey = target?.key ?? null;
  const boardRoutingSubagentId = target?.subagentId ?? null;
  const boardRoutingChildThreadId = target?.childThreadId ?? null;
  const boardRoutingOrigin = target?.origin ?? null;
  const boardRouting = useMemo(
    () =>
      buildChildSteerBoardRouting(
        boardRoutingKey === null || boardRoutingSubagentId === null || boardRoutingOrigin === null
          ? null
          : {
              key: boardRoutingKey,
              subagentId: boardRoutingSubagentId,
              childThreadId: boardRoutingChildThreadId,
              origin: boardRoutingOrigin,
            },
      ),
    [boardRoutingChildThreadId, boardRoutingKey, boardRoutingOrigin, boardRoutingSubagentId],
  );

  if (target === null) {
    return null;
  }

  const sendKey = target.childThreadId ?? target.key;

  return (
    <BoardFeedbackRoutingContext.Provider value={boardRouting}>
      <LiveChildInspectorBody
        key={`${target.owningThreadId}:${target.subagentId}`}
        inspectorRef={inspectorRef}
        pendingSiblingFocusRef={pendingSiblingFocusRef}
        sendingSteer={sendingSteerKeys.has(sendKey)}
        steerError={steerErrorByKey[sendKey] ?? null}
        onBeginChildSend={beginChildSend}
        onEndChildSend={endChildSend}
        onClearSteerError={() => clearChildSendError(sendKey)}
        showNavToggle={showNavToggle}
        onOpenNav={onOpenNav}
        onBack={onBack}
        backLabel={backLabel}
        onOpenImage={onOpenImage}
        onForwardedShortcut={onForwardedShortcut}
      />
    </BoardFeedbackRoutingContext.Provider>
  );
}

function consumeInspectorRestore(restore: AttentionScrollRestore): void {
  useCockpitStore.getState().consumeAttentionScrollRestore("inspector", restore);
}

function LiveChildInspectorBody({
  inspectorRef,
  pendingSiblingFocusRef,
  sendingSteer,
  steerError,
  onBeginChildSend,
  onEndChildSend,
  onClearSteerError,
  showNavToggle,
  onOpenNav,
  onBack,
  backLabel,
  onOpenImage,
  onForwardedShortcut,
}: LiveChildInspectorProps & {
  readonly pendingSiblingFocusRef: RefObject<boolean>;
  readonly sendingSteer: boolean;
  readonly steerError: string | null;
  readonly onBeginChildSend: (sendKey: string, draftKey: string) => boolean;
  readonly onEndChildSend: (sendKey: string, draftKey: string, error: string | null) => void;
  readonly onClearSteerError: () => void;
}) {
  const t = useT("fleet");
  const inspectedChild = useCockpitStore((state) => state.inspectedChild);
  const siblingEntries = useCockpitStore((state) =>
    selectThreadFleet(state, state.inspectedChild.target?.owningThreadId ?? null),
  );
  const childShell = useCockpitStore((state) => {
    const childThreadId = state.inspectedChild.target?.childThreadId ?? null;
    return childThreadId !== null ? (state.shell.threadsById[childThreadId] ?? null) : null;
  });
  const projectRoot = useCockpitStore((state) => {
    const childThread = state.inspectedChild.activeThread.projection?.thread;
    if (childThread) {
      return (
        childThread.worktreePath ??
        state.shell.projectsById[childThread.projectId]?.workspaceRoot ??
        null
      );
    }
    const activeThread = state.activeThread.projection?.thread;
    const owning =
      activeThread?.id === state.inspectedChild.target?.owningThreadId ? activeThread : null;
    return (
      owning?.worktreePath ??
      (owning ? (state.shell.projectsById[owning.projectId]?.workspaceRoot ?? null) : null)
    );
  });
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);
  const pinnedKeys = usePinnedSeatKeys(inspectedChild.target?.owningThreadId ?? null);
  // Fallback to subagentId preserves unsent drafts across late childThreadId key binding.
  const steerText = useCockpitStore((state) => {
    const currentTarget = state.inspectedChild.target;
    if (currentTarget === null) return "";
    return (
      state.inspectorSteerDraftsByChildKey[currentTarget.key] ??
      (currentTarget.subagentId !== currentTarget.key
        ? state.inspectorSteerDraftsByChildKey[currentTarget.subagentId]
        : undefined) ??
      ""
    );
  });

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
  const setInspectorSteerDraft = useCockpitStore((state) => state.setInspectorSteerDraft);
  const setHalfTileMode = useCockpitStore((state) => state.setHalfTileMode);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);

  const isHalfTileViewport = useIsHalfTileViewport(
    showNavToggle === undefined || onBack === undefined,
  );
  const activeTab = useCockpitStore((state) => state.inspectorTab);
  const setActiveTab = useCockpitStore((state) => state.setInspectorTab);
  const scrollRestore = useCockpitStore((state) => state.attentionScrollRestores.inspector);
  const [mountedAtMs] = useState(() => Date.now());
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [workingSetExpanded, setWorkingSetExpanded] = useState(false);
  const [sentMessage, setSentMessage] = useState<{ threadId: string; messageId: string } | null>(
    null,
  );
  const serverDraining = useCockpitStore(
    (state) => state.serverConfig.config?.drainState?.draining === true,
  );
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [confirmForceStopThreadId, setConfirmForceStopThreadId] = useState<string | null>(null);
  const [cvBusy, setCvBusy] = useState(false);
  const { feedback: cvFeedback, showFeedback: showCvFeedback } = useTimedFeedback<
    WireClaudeVilleFocusStatus | "copied_id" | "copied_diff"
  >(CV_FEEDBACK_DURATION_MS);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stopButtonRef = useRef<HTMLButtonElement | null>(null);
  const tape = useCockpitStore((state) => {
    const key = state.inspectedChild.target?.key;
    return key === undefined ? undefined : state.neuralTapeBySeatKey[key];
  });
  const target = inspectedChild.target;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores focus to inspector container after j/k or sibling switch remounts body
  useEffect(() => {
    if (!pendingSiblingFocusRef.current) return;
    pendingSiblingFocusRef.current = false;
    inspectorRef?.current?.focus();
  }, [inspectorRef, pendingSiblingFocusRef]);

  const currentSiblingIndex = useMemo(() => {
    if (target === null) return -1;
    const entry =
      findFleetTask(siblingEntries, target.subagentId, null) ??
      findFleetTask(siblingEntries, target.key, target.childThreadId);
    return entry === undefined ? -1 : siblingEntries.indexOf(entry);
  }, [siblingEntries, target]);

  const matchedEntry =
    currentSiblingIndex >= 0 ? (siblingEntries[currentSiblingIndex] ?? null) : null;
  const seatLive = matchedEntry?.isActive === true;
  const nowMs = useSharedClock(seatLive, SEAT_CLOCK_TICK_MS);
  const resultItemId = matchedEntry?.origin === "app_owned" ? matchedEntry.turnItemId : null;
  const resultThreadId = target?.owningThreadId;
  const resultReady = matchedEntry?.turnItemSettled === true;
  const [structuredDetail, setStructuredDetail] = useState<{
    readonly itemId: string;
    readonly result: WireDelegatedStructuredResult | undefined;
    readonly error: string | null;
  }>();
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- loads the settled JSON when the result tab opens
  useEffect(() => {
    if (
      !resultReady ||
      activeTab !== "final" ||
      resultItemId === null ||
      resultThreadId === undefined ||
      structuredDetail?.itemId === resultItemId
    )
      return;
    let current = true;
    void getTurnItem(resultThreadId, resultItemId).then(
      ({ structuredResult }) => {
        if (current) {
          setStructuredDetail({ itemId: resultItemId, result: structuredResult, error: null });
        }
      },
      (error: unknown) => {
        if (current) {
          setStructuredDetail({
            itemId: resultItemId,
            result: undefined,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [activeTab, getTurnItem, resultItemId, resultReady, resultThreadId, structuredDetail?.itemId]);
  const structuredResult =
    structuredDetail?.itemId === resultItemId ? structuredDetail.result : undefined;
  const structuredError = structuredDetail?.itemId === resultItemId ? structuredDetail.error : null;

  const childProjection = inspectedChild.activeThread.projection;
  const childActiveRun = selectActiveRun(childProjection);
  const childStopStatus = useCockpitStore((state) =>
    stopStatus(state, childProjection, childActiveRun),
  );
  const visibleRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> =
    childProjection?.visibleTurnItems ?? [];
  const nativeSteps: ReadonlyArray<WireOrchestrationV2NativeChildStep> =
    inspectedChild.nativeWork?.steps ?? [];

  const firstVisibleRow = visibleRows[0];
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
    handleKeyDown,
    jumpToLatest,
    captureScrollBaseline,
    releaseFollow,
  } = useFollowBottom({
    scopeKey: `${target?.key ?? "none"}:${activeTab}`,
    attentionScope: target === null ? "" : `inspector:${target.key}:${activeTab}`,
    scrollRestore,
    onScrollRestored: consumeInspectorRestore,
    contentSignature,
    topSignature: firstVisibleRow
      ? `${firstVisibleRow.sourceThreadId}:${firstVisibleRow.sourceItemId}`
      : "",
    ready: isNativeSnapshotMode
      ? inspectedChild.nativeWork !== null || inspectedChild.nativeError !== null
      : childProjection !== null,
  });
  const tabIdBase = useId();
  const tabPanelId = `${tabIdBase}-panel`;

  const { expandedTools, onToolExpansion } = useToolExpansion();
  const displayEntries = useMemo<ReadonlyArray<InspectorDisplayEntry>>(
    () =>
      groupToolRuns(
        visibleRows.map((row, index) => ({
          kind: "row" as const,
          key: `${row.sourceThreadId}:${row.sourceItemId}`,
          row,
          index,
        })),
        (entry) => entry.row,
        (run) => ({
          kind: "tool_group" as const,
          key: `tool-group:${run[0]!.key}`,
          rows: run.map((entry) => entry.row),
        }),
        expandedTools,
      ),
    [expandedTools, visibleRows],
  );

  if (target === null) {
    return null;
  }

  const updateSteerDraft = (nextValue: string) => {
    setInspectorSteerDraft(target.key, nextValue);
    if (
      target.subagentId !== target.key &&
      target.subagentId in useCockpitStore.getState().inspectorSteerDraftsByChildKey
    ) {
      setInspectorSteerDraft(target.subagentId, "");
    }
  };

  const handleOpenImage = onOpenImage ?? NOOP_OPEN_IMAGE;
  const childPendingActions = selectPendingOperatorActions(childProjection);
  const childShellPendingRequest = childShell?.pendingRuntimeRequest ?? null;
  const status = matchedEntry ? describeAgentStatus(matchedEntry, childShell) : null;

  const isActive = status ? status.isActive : childActiveRun !== null;
  const childActiveRunId = childActiveRun?.id ?? childShell?.activeRunId ?? null;
  const showConfirmForceStop =
    confirmForceStopThreadId !== null &&
    confirmForceStopThreadId === target.childThreadId &&
    childActiveRunId === null &&
    (isActive || matchedEntry?.isPaused === true);
  // Disarm if the child thread changed, a runId arrived, or the seat is no longer active/paused.
  if (confirmForceStopThreadId !== null && !showConfirmForceStop) {
    setConfirmForceStopThreadId(null);
  }
  const hasChildShellOperatorRequest =
    childShellPendingRequest !== null &&
    childShellPendingRequest.kind !== "user_input" &&
    (childShell?.pendingOperatorActionCount === undefined ||
      childShell.pendingOperatorActionCount > 0);
  const hasPendingAttention =
    childPendingActions.length > 0 ||
    (status?.needsOperatorAttention === true && status.kind !== "paused") ||
    (matchedEntry === null && hasChildShellOperatorRequest);

  const firstPendingRequestId: string | null = (() => {
    for (const action of childPendingActions) {
      if (action.kind !== "secret" && action.requestId) {
        return action.requestId;
      }
    }
    if (matchedEntry !== null) {
      const resolved = resolveFirstOperatorPendingRequestId(
        matchedEntry,
        childShell ? { [childShell.id]: childShell } : undefined,
      );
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

  const provider = resolveProviderIdentityKey(
    matchedEntry?.providerDriver,
    matchedEntry?.providerInstanceId || childProjection?.thread.providerInstanceId,
  );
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
  const isPinned = pinnedKeys.includes(target.key) || pinnedKeys.includes(target.subagentId);

  const showBackButton = onBack !== undefined || (isHalfTileViewport && halfTileMode === "inspect");
  const handleBack = onBack ?? (() => setHalfTileMode("orchestrate"));
  const resolvedBackLabel = backLabel ?? t("Fleet");
  const shouldShowNavToggle =
    showNavToggle ?? (onOpenNav !== undefined || showBackButton || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));

  const toolRows = visibleRows.filter((row) => TOOL_ITEM_TYPES.has(row.item.type));
  const latestAppAssistant: {
    readonly text: string | null;
    readonly threadId: string | null;
    readonly messageId: string | undefined;
  } = (() => {
    for (let idx = visibleRows.length - 1; idx >= 0; idx -= 1) {
      const row = visibleRows[idx];
      if (!row) continue;
      const item = row.item;
      if (item.type === "assistant_message" && item.text.trim().length > 0) {
        return {
          text: item.text,
          threadId: target.childThreadId ?? row.sourceThreadId,
          messageId: item.messageId,
        };
      }
    }
    const turnItems = childProjection?.turnItems ?? [];
    for (let idx = turnItems.length - 1; idx >= 0; idx -= 1) {
      const item = turnItems[idx];
      if (item?.type === "assistant_message" && item.text.trim().length > 0) {
        return {
          text: item.text,
          threadId: target.childThreadId ?? item.threadId,
          messageId: item.messageId,
        };
      }
    }
    return {
      text: matchedEntry?.fullResult ?? matchedEntry?.resultPreview ?? null,
      threadId: target.childThreadId ?? target.owningThreadId,
      messageId: undefined,
    };
  })();
  const latestAppAssistantText = latestAppAssistant.text;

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

  const phasePill: { readonly label: string; readonly tone: AgentStatusTone } = (() => {
    if (status !== null) {
      switch (status.kind) {
        case "needs_you":
          return { label: t("Needs You"), tone: status.tone };
        case "done":
          return { label: t("Completed"), tone: "success" };
        case "failed":
          return { label: t("Failed"), tone: "failed" };
        case "stopped":
          return { label: status.label, tone: "muted" };
        case "interrupted":
          return { label: t("Interrupted"), tone: "muted" };
        case "tool":
          return {
            label: status.code === "WORKING" ? t("Running tool") : status.label,
            tone: status.tone,
          };
        default:
          return { label: status.label, tone: status.tone };
      }
    }
    if (hasPendingAttention) return { label: t("Needs You"), tone: "needs_you" };
    if (childActiveRun !== null) return { label: t("Thinking"), tone: "working" };
    return { label: t("Completed"), tone: "success" };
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
  const workingSetTail = workingSet
    .toSorted((left, right) => right.at - left.at)
    .slice(0, WORKING_SET_TAIL);
  const workspace = matchedEntry?.workspace?.status === "ready" ? matchedEntry.workspace : null;
  const waitState =
    matchedEntry === null
      ? null
      : resolveSeatWaitState(
          matchedEntry,
          matchedEntry.isActive &&
            !matchedEntry.isPaused &&
            status?.needsOperatorAttention !== true &&
            status?.kind !== "asked_parent" &&
            matchedEntry.phase !== "awaiting_approval" &&
            matchedEntry.pendingActions.length === 0,
          nowMs,
        );
  const showTape = tape !== undefined && tape.length > 0;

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
      showCvFeedback(result.status);
    } catch {
      showCvFeedback("unreachable");
    } finally {
      setCvBusy(false);
    }
  };

  const handleCopySubagentId = () => {
    void copyWithFeedback(target.subagentId, () => showCvFeedback("copied_id"));
  };

  const openWorktree = () => {
    if (workspace === null) return;
    void openInEditor({
      editor: resolvePreferredEditor(availableEditors),
      cwd: workspace.worktreePath,
      projectRoot: workspace.worktreePath,
    }).catch(() => undefined);
  };

  const copyDiffCommand = () => {
    if (workspace === null) return;
    void copyWithFeedback(`git diff ${workspace.baseCommitSha}..${workspace.headCommitSha}`, () =>
      showCvFeedback("copied_diff"),
    );
  };

  const resolveStopRunId = (): string | null => {
    if (matchedEntry?.runId) return matchedEntry.runId;
    const waveId = matchedEntry?.waveId ?? "";
    const marker = waveId.indexOf(":wave-");
    if (marker > 0) return waveId.slice(0, marker);
    const owningProjection = useCockpitStore.getState().activeThread.projection;
    if (owningProjection?.thread.id === target.owningThreadId) {
      return selectActiveRun(owningProjection)?.id ?? owningProjection.runs.at(-1)?.id ?? null;
    }
    const owningShell = useCockpitStore.getState().shell.threadsById[target.owningThreadId];
    return owningShell?.activeRunId ?? owningShell?.latestRunId ?? null;
  };

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    setConfirmForceStopThreadId(null);
    try {
      await stopSubagent(target.owningThreadId, {
        subagentId: matchedEntry?.subagentId ?? target.subagentId,
        childThreadId: target.childThreadId,
        runId: resolveStopRunId(),
      });
    } catch (error) {
      if (error instanceof ChildForceStopConfirmationRequiredError) {
        setConfirmForceStopThreadId(error.childThreadId);
      } else {
        setStopError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setStopping(false);
    }
  };

  const handleConfirmForceStop = async () => {
    if (stopping || confirmForceStopThreadId === null) return;
    const threadToStop = confirmForceStopThreadId;
    setStopping(true);
    setStopError(null);
    try {
      await confirmChildForceStop(useCockpitStore.getState(), target.owningThreadId, {
        subagentId: matchedEntry?.subagentId ?? target.subagentId,
        childThreadId: threadToStop,
        runId: resolveStopRunId(),
      });
      setConfirmForceStopThreadId(null);
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };

  const childAction =
    stopping || serverDraining || childStopStatus
      ? "queue"
      : activeMessageAction(childProjection, childActiveRun, {
          text: steerText,
          attachments: [],
          modelSelection: null,
        });
  const shortcut = IS_MAC ? "⌘↵" : "Ctrl+Enter";
  const actionLabel =
    childAction === "steer"
      ? t("Steer")
      : childAction === "restart"
        ? t("Interrupt & restart")
        : t("Queue");
  const cvFeedbackLabel =
    cvFeedback === null
      ? null
      : cvFeedback === "copied_id"
        ? t("Copied ID")
        : cvFeedback === "copied_diff"
          ? t("Copied diff")
          : labelForClaudeVilleStatus(cvFeedback);
  const submitChildMessage = async (intent: ComposerSendIntent) => {
    if (target.origin !== "app_owned" || target.childThreadId === null || sendingSteer) return;
    const submittedKey = target.key;
    const submittedSubagentId = target.subagentId;
    const submittedChildThreadId = target.childThreadId;
    const submittedSendKey = submittedChildThreadId;
    const submittedRaw = steerText;
    const trimmed = submittedRaw.trim();
    if (trimmed.length === 0) return;
    if (!onBeginChildSend(submittedSendKey, submittedChildThreadId)) return;

    let errorMessage: string | null = null;
    try {
      const command = buildMessageDispatch(submittedChildThreadId, childActiveRun?.id ?? null, {
        text: trimmed,
        attachments: [],
        modelSelection: null,
        freshContext: false,
        intent,
      });
      await dispatchCommand(command);
      if (childActiveRun)
        setSentMessage({ threadId: submittedChildThreadId, messageId: command.messageId });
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
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      onEndChildSend(submittedSendKey, submittedChildThreadId, errorMessage);
    }
  };

  const handleSteerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !isImeKeyEvent(event)) {
      event.preventDefault();
      if (event.repeat) return;
      const intent = resolveComposerSendIntent({
        activeAction: childActiveRun ? childAction : null,
        ctrlOrMeta: event.ctrlKey || event.metaKey,
      });
      void submitChildMessage(intent);
    }
  };

  const moreMenuItems: ReadonlyArray<ContextMenuItem> = [
    ...(target.childThreadId !== null
      ? [
          {
            kind: "action" as const,
            id: "open-thread",
            label: t("Open as full thread"),
            onSelect: () => selectThread(target.childThreadId!),
          },
        ]
      : []),
    {
      kind: "action",
      id: "open-claudeville",
      label: t("Open in ClaudeVille"),
      disabled: cvBusy,
      onSelect: () => void handleFocusClaudeVille(),
    },
    {
      kind: "action",
      id: "copy-subagent-id",
      label: t("Copy subagent ID"),
      onSelect: handleCopySubagentId,
    },
  ];

  const handleAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isImeOrEditableKeyEvent(event)) return;

    if (event.key === "Escape" && showConfirmForceStop) {
      event.preventDefault();
      event.stopPropagation();
      setConfirmForceStopThreadId(null);
      stopButtonRef.current?.focus();
      return;
    }

    if (siblingEntries.length < 2) return;

    if (event.key === "j") {
      event.preventDefault();
      stepSibling(1);
    } else if (event.key === "k") {
      event.preventDefault();
      stepSibling(-1);
    }
  };

  const finalTabLabel = isActive ? t("Latest message") : t("Result");
  const tabs: ReadonlyArray<{ readonly id: typeof activeTab; readonly label: string }> = [
    { id: "all", label: t("All") },
    { id: "tools", label: t("Tools") },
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
      aria-label={t("Live child inspector")}
      onKeyDown={handleAsideKeyDown}
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] focus:outline-none"
    >
      <header className="shrink-0 bg-[var(--surface-canvas)]">
        <div className="flex h-[var(--topbar-height)] items-center justify-between gap-1.5 border-b border-[var(--hairline-subtle)]/60 px-3">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {shouldShowNavToggle ? (
              <button
                type="button"
                aria-label={t("Open navigation rail ({keys})", { keys: SHORTCUT.search })}
                onClick={handleOpenNav}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {showBackButton ? (
              <button
                type="button"
                aria-label={t("Back to {label}", { label: resolvedBackLabel })}
                onClick={handleBack}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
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
              mood={
                status
                  ? deriveAgentPortraitMood(status, matchedEntry?.role)
                  : hasPendingAttention
                    ? "blocked"
                    : isActive
                      ? "working"
                      : "done"
              }
              size={24}
              fallbackIconSize={14}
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
            {siblingEntries.length >= 2 ? (
              <div
                data-inspector-sibling-switcher="true"
                className="mr-0.5 flex items-center text-[var(--ink-muted)]"
              >
                <button
                  type="button"
                  aria-label={t("Previous subagent")}
                  onClick={() => stepSibling(-1)}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="tabular-nums font-mono text-2xs">
                  {currentSiblingIndex >= 0 ? currentSiblingIndex + 1 : 1}/{siblingEntries.length}
                </span>
                <button
                  type="button"
                  aria-label={t("Next subagent")}
                  onClick={() => stepSibling(1)}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}

            <button
              type="button"
              aria-pressed={isPinned}
              aria-label={isPinned ? t("Unpin from compare") : t("Pin for compare")}
              onClick={() => togglePinForCompare(target.owningThreadId, target.key)}
              className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] ${
                isPinned
                  ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <Pin className="h-3.5 w-3.5" />
            </button>

            {isActive || matchedEntry?.isPaused ? (
              <button
                ref={stopButtonRef}
                type="button"
                disabled={stopping || childStopStatus !== null}
                aria-label={stopping || childStopStatus ? t("Stopping agent") : t("Stop agent")}
                onClick={() => void handleStop()}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-40"
              >
                <Square className="h-3.5 w-3.5" />
                <span className="sr-only">
                  {stopping || childStopStatus ? t("Stopping...") : t("Stop")}
                </span>
              </button>
            ) : null}

            <OverflowMenuButton
              label={t("Inspector actions")}
              menuLabel={t("Subagent actions")}
              items={moreMenuItems}
              className="size-7 hover:bg-[var(--surface-hover)]"
            />

            <button
              type="button"
              aria-label={t("Close inspector")}
              onClick={() => inspectSubagent(null)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--hairline-subtle)]/60 px-3 py-1.5">
          <div
            role="tablist"
            aria-label={t("Child inspector tabs")}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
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
                  id={`${tabIdBase}-tab-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls={tabPanelId}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-chip)] px-2 py-0.5 text-2xs font-medium ${
                    selected
                      ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.id === "tools" ? (
                    <span className="tabular-nums font-mono text-2xs opacity-75">
                      {toolTabCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div
            data-inspector-telemetry-strip="true"
            className="flex min-w-0 grow flex-wrap items-center justify-end gap-x-1.5 gap-y-1 font-mono text-2xs text-[var(--ink-muted)]"
          >
            <span
              data-inspector-status-pill="true"
              className={`inline-flex shrink-0 items-center rounded-[var(--radius-chip)] px-1.5 py-0.5 font-sans font-medium ${statusPillClasses(phasePill.tone)}`}
            >
              {phasePill.label}
            </span>
            <TurnProgress pause={matchedEntry?.pause ?? null} />
            {showTape ? (
              <NeuralTapeSpark
                samples={tape}
                stalled={waitState?.kind === "flatline"}
                width={48}
                height={12}
                ariaLabel={t("{title} activity tape", { title })}
                className="shrink-0"
              />
            ) : null}
            {waitState !== null ? (
              <span
                className={`hud-stamp shrink-0 ${waitState.kind === "flatline" ? "hud-flatline-stamp" : "hud-wait-stamp"}`}
                data-inspector-seat-wait={waitState.kind}
              >
                {formatSeatWaitState(waitState)}
              </span>
            ) : null}
            {/* Zero basis: the label fills leftover room and truncates instead of forcing a wrap. */}
            {modelEffort ? (
              <span className="w-0 grow truncate text-right">{modelEffort}</span>
            ) : null}
            <ElapsedTimer
              startedAtMs={startedAtMs}
              completedAtMs={effectiveCompletedAtMs}
              format={isActive ? "detailed" : "compact"}
              className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
            />
            {totalTokens !== null ? (
              <span className="tabular-nums shrink-0">
                {t("{tokens} tok", { tokens: formatCompactTokens(totalTokens) })}
              </span>
            ) : null}
            {cvFeedbackLabel ? (
              <span role="status" className="hud-stamp hud-cv-stamp shrink-0">
                {cvFeedbackLabel}
              </span>
            ) : null}
          </div>
        </div>

        {matchedEntry?.pause ? (
          <div
            data-inspector-paused-banner="true"
            className="space-y-1 border-b border-[var(--hairline-subtle)]/60 bg-[var(--status-needs-you-surface)] px-3 py-1.5 text-xs"
          >
            <div className="font-medium text-[var(--status-needs-you)]">
              {t("Paused · {reason}", {
                reason: formatPausedReason(matchedEntry.pause, matchedEntry.executionTimeoutMs),
              })}
            </div>
            {matchedEntry.pause.partialSummary ? (
              <p className="line-clamp-2 text-[var(--ink-secondary)]">
                {matchedEntry.pause.partialSummary}
              </p>
            ) : null}
            <PausedTaskContinue
              parentThreadId={matchedEntry.owningThreadId}
              taskId={matchedEntry.subagentId}
              pause={matchedEntry.pause}
              withPrompt={true}
              allowStop={true}
            />
          </div>
        ) : null}
      </header>

      {/* Main scroll region wired to shared useFollowBottom + floating Jump to latest pill */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          data-inspector-scroller="true"
          id={tabPanelId}
          role="tabpanel"
          aria-labelledby={`${tabIdBase}-tab-${activeTab}`}
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3.5 py-3"
        >
          <div ref={contentRef} className="space-y-2.5">
            {showConfirmForceStop ? (
              <div
                role="alert"
                data-confirm-force-stop-child="true"
                className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-3 py-1.5 text-2xs text-[var(--status-failed)]"
              >
                <p>{t("Active run could not be verified. Force stop the entire child thread?")}</p>
                <div className="mt-1 flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={() => setConfirmForceStopThreadId(null)}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 hover:bg-[var(--surface-hover)] disabled:opacity-40"
                  >
                    {t("Cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={() => void handleConfirmForceStop()}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                  >
                    {t("Force stop thread")}
                  </button>
                </div>
              </div>
            ) : null}

            {stopError ? (
              <div
                role="alert"
                className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-3 py-1.5 text-2xs text-[var(--status-failed)]"
              >
                {stopError}
              </div>
            ) : null}

            {pinnedPlan !== null ? (
              <div
                data-inspector-plan-bar="true"
                className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1.5"
              >
                <button
                  type="button"
                  aria-expanded={pinnedPlan.steps.length > 0 ? planExpanded : undefined}
                  disabled={pinnedPlan.steps.length === 0}
                  onClick={() => {
                    if (!planExpanded) releaseFollow();
                    setPlanExpanded(!planExpanded);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 text-left text-2xs hover:text-[var(--ink-primary)] disabled:cursor-default"
                >
                  {pinnedPlan.steps.length > 0 ? (
                    planExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    )
                  ) : null}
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

            {workspace !== null ? (
              <div
                className="hud-diff-ledger"
                role="group"
                aria-label={t("Worktree diff ledger")}
                data-inspector-diff-ledger="true"
              >
                <span className="hud-diff-ledger-head">
                  <span className="hud-diff-ledger-title">{t("DIFF LEDGER")}</span>
                  <DiffTapeBar
                    stat={parseWorkspaceDiffStat(workspace.diffStat)}
                    commitCount={workspace.commitCount}
                    dirtyFileCount={workspace.dirtyFileCount}
                  />
                </span>
                <span className="hud-strike-actions">
                  <button
                    type="button"
                    className="hud-strike-btn"
                    data-size="sm"
                    data-variant="cyan"
                    aria-label={t("Open worktree in editor")}
                    title={workspace.worktreePath}
                    onClick={openWorktree}
                  >
                    {t("OPEN WT")}
                  </button>
                  <button
                    type="button"
                    className="hud-strike-btn"
                    data-size="sm"
                    data-variant="cyan"
                    aria-label={t("Copy diff command")}
                    title={`git diff ${workspace.baseCommitSha}..${workspace.headCommitSha}`}
                    onClick={copyDiffCommand}
                  >
                    {t("COPY DIFF")}
                  </button>
                </span>
              </div>
            ) : null}

            {workingSet.length > 0 ? (
              <div
                data-inspector-working-set="true"
                className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1"
              >
                <button
                  type="button"
                  aria-expanded={workingSetExpanded}
                  onClick={() => {
                    if (!workingSetExpanded) releaseFollow();
                    setWorkingSetExpanded(!workingSetExpanded);
                  }}
                  className="flex w-full cursor-pointer items-center gap-1.5 py-0.5 text-left text-2xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  {workingSetExpanded ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <FileCode2 className="h-3 w-3 shrink-0" />
                  <span className="tabular-nums font-medium">
                    {t("Working set ({count})", { count: workingSet.length })}
                  </span>
                </button>

                {!workingSetExpanded ? (
                  <div
                    className="hud-ws-tail pb-1"
                    data-inspector-working-set-tail="true"
                    aria-label={t("Latest working set paths")}
                  >
                    {workingSetTail.map((entry) => (
                      <span key={`${entry.op}:${entry.path}:${entry.at}`} className="hud-ws-row">
                        <span className="hud-op-glyph" data-op={entry.op} title={entry.op}>
                          {OP_GLYPH[entry.op]}
                        </span>
                        <span className="min-w-0 truncate">{shortFileName(entry.path)}</span>
                      </span>
                    ))}
                  </div>
                ) : null}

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
            {status?.kind === "failed" && status.detail ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">{status.detail}</span>
              </div>
            ) : null}

            {hasPendingAttention ? (
              <div className="flex items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-3 py-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--status-needs-you)]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {t("This subagent has pending operator requests.")}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const state = useCockpitStore.getState();
                    if (matchedEntry) reviewFleetAgent(state, matchedEntry, firstPendingRequestId);
                    else
                      state.jumpToAttention(target.owningThreadId, {
                        childKey: target.key,
                        requestId: firstPendingRequestId,
                      });
                  }}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] bg-[var(--status-needs-you)] px-2.5 py-1 text-2xs font-semibold text-[var(--status-needs-you-foreground)] hover:opacity-90"
                >
                  {t("Review in Needs You")}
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
                      onClick={() => {
                        captureScrollBaseline();
                        void loadInspectedChildOlderHistory().catch(() => undefined);
                      }}
                      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] px-2.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                    >
                      <History className="h-3 w-3" />
                      {inspectedChild.activeThread.loadingOlderHistory
                        ? t("Loading earlier...")
                        : t("Load earlier")}
                    </button>
                  </div>
                ) : null}

                {activeTab === "all" ? (
                  childProjection === null ? (
                    <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-xs text-[var(--ink-muted)]">
                      {inspectedChild.activeThread.error ? (
                        <span className="text-[var(--status-failed)]">
                          {inspectedChild.activeThread.error}
                        </span>
                      ) : (
                        t("Synchronizing child stream...")
                      )}
                    </div>
                  ) : visibleRows.length === 0 ? (
                    <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                      {t("No child activity yet.")}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {displayEntries.map((entry) => {
                        if (entry.kind === "tool_group") {
                          return (
                            <InspectorToolGroupRow
                              key={entry.key}
                              onExpandedChange={(expanded) => onToolExpansion(entry.key, expanded)}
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
                                  className="tabular-nums inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] px-2.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                                >
                                  <Layers className="h-3 w-3" />
                                  {loadingDeferred
                                    ? t("Loading work steps...")
                                    : t("Show {count} collapsed work steps", {
                                        count: deferred.itemCount,
                                      })}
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
                                <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-message)] px-3 py-2 text-xs">
                                  <div className="mb-1 flex items-center justify-between text-2xs text-[var(--ink-muted)]">
                                    <span className="font-medium text-[var(--ink-secondary)]">
                                      {t("Prompt")}
                                    </span>
                                    <span className="tabular-nums font-mono">
                                      <RelativeAge timestamp={row.item.updatedAt} />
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
                                    {t("Assistant")}
                                  </span>
                                  <span className="tabular-nums font-mono">
                                    <RelativeAge timestamp={row.item.updatedAt} />
                                  </span>
                                </div>
                                <MarkdownContent
                                  markdown={row.item.text}
                                  threadId={target.childThreadId ?? rowThreadId}
                                  messageId={row.item.messageId}
                                  allowLocalMedia
                                  streaming={Boolean(row.item.streaming)}
                                  projectRoot={projectRoot}
                                  onOpenImage={handleOpenImage}
                                />
                              </div>
                            ) : (
                              <CommandRow
                                threadId={rowThreadId}
                                onExpandedChange={(expanded) =>
                                  onToolExpansion(entry.key, expanded)
                                }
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
                    <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                      {t("No tool calls yet.")}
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
                  <>
                    {structuredError !== null ? (
                      <div
                        role="alert"
                        className="mb-2 flex items-center justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
                      >
                        <span className="min-w-0 break-words">{structuredError}</span>
                        <button
                          type="button"
                          onClick={() => setStructuredDetail(undefined)}
                          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                        >
                          <RefreshCw className="h-3 w-3" />
                          {t("Retry")}
                        </button>
                      </div>
                    ) : null}
                    {structuredResult?.status === "accepted" ? (
                      <pre
                        aria-label={t("Structured result")}
                        className="overflow-auto whitespace-pre-wrap break-words p-3 text-xs"
                      >
                        {JSON.stringify(structuredResult.value, null, 2)}
                      </pre>
                    ) : null}
                    {latestAppAssistantText || structuredResult?.status !== "accepted" ? (
                      <FinalAnswerPane
                        headingLabel={finalTabLabel}
                        markdown={latestAppAssistantText}
                        emptyLabel={
                          isActive ? t("No assistant output yet.") : t("No final answer yet.")
                        }
                        threadId={latestAppAssistant.threadId}
                        messageId={latestAppAssistant.messageId}
                        allowLocalMedia
                        projectRoot={projectRoot}
                        onOpenImage={handleOpenImage}
                      />
                    ) : null}
                  </>
                )}
              </>
            ) : (
              <>
                {inspectedChild.nativeError ? (
                  <div
                    role="alert"
                    className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
                  >
                    {inspectedChild.nativeError}
                  </div>
                ) : null}

                {activeTab === "all" ? (
                  <div className="space-y-2.5">
                    {inspectedChild.nativeWork?.prompt || matchedEntry?.promptPreview ? (
                      <div className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]">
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
                          <span className="font-medium text-[var(--ink-secondary)]">
                            {t("Prompt")}
                          </span>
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
                      <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                        {t("No native steps captured yet.")}
                      </div>
                    ) : (
                      keyedNativeSteps.map(({ step, key, toolCalls }) => (
                        <div
                          key={key}
                          className="space-y-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3"
                        >
                          <div className="flex items-center justify-between gap-2 text-2xs text-[var(--ink-muted)]">
                            <span className="tabular-nums font-mono font-medium text-[var(--ink-secondary)]">
                              {t("Step {index} · {type}", {
                                index: step.index + 1,
                                type: step.type,
                              })}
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
                        {t("Snapshot truncated by provider.")}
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
                    <div className="rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-4 text-center text-xs text-[var(--ink-muted)]">
                      {t("No tool calls yet.")}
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
                    emptyLabel={
                      isActive ? t("No assistant output yet.") : t("No final answer yet.")
                    }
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
              {t("Jump to latest")}
            </button>
          </div>
        ) : null}
      </div>

      {canDirectSteer ? (
        <footer className="shrink-0 space-y-1.5 bg-[var(--surface-canvas)] px-3 pt-1.5 pb-3">
          {stopping || childStopStatus ? (
            <p role="status" className="text-2xs text-[var(--ink-secondary)]">
              {childStopStatus ?? t("Stopping...")}
            </p>
          ) : null}
          {sentMessage && sentMessage.threadId === target.childThreadId && !steerText ? (
            <div role="status" className="pb-1 text-2xs text-[var(--ink-secondary)]">
              {deliveryReceipt(childProjection, sentMessage.messageId)}
            </div>
          ) : null}
          {steerError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
            >
              <span className="truncate">{steerError}</span>
              <button
                type="button"
                aria-label={t("Dismiss child composer error")}
                onClick={onClearSteerError}
                className="cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--status-failed)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : null}

          <div className="rounded-[var(--radius-card)] border border-[var(--hairline-composer)] bg-[var(--surface-panel)] shadow-[var(--shadow-composer)] focus-within:border-[var(--hairline-focus)]">
            <textarea
              rows={2}
              value={steerText}
              onChange={(event) => {
                setSentMessage(null);
                updateSteerDraft(event.target.value);
              }}
              onKeyDown={handleSteerKeyDown}
              aria-label={t("Direct steer or follow-up message")}
              placeholder={
                childActiveRun !== null
                  ? childAction === "queue"
                    ? t("Queue (Enter or {shortcut})", { shortcut })
                    : t("Queue (Enter) · {action} ({shortcut})", { action: actionLabel, shortcut })
                  : t("Send follow-up to child agent...")
              }
              className="block w-full min-w-0 resize-none overflow-x-hidden overflow-y-auto bg-transparent px-3 pt-2.5 pb-1.5 text-xs leading-relaxed break-words text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2 px-2.5 pb-2">
              <div className="flex items-center gap-1.5">
                {childActiveRun !== null ? (
                  <>
                    {childAction !== "queue" ? (
                      <button
                        type="button"
                        disabled={steerText.trim().length === 0 || sendingSteer}
                        onClick={() => void submitChildMessage(childAction)}
                        aria-label={t("{action} child agent ({shortcut})", {
                          action: actionLabel,
                          shortcut,
                        })}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-2.5 text-2xs font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-active)] disabled:opacity-35"
                      >
                        <CornerDownRight className="h-3 w-3" />
                        {actionLabel}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={steerText.trim().length === 0 || sendingSteer}
                      onClick={() => void submitChildMessage("queue")}
                      aria-label={
                        childAction === "queue"
                          ? t("Queue message for child agent (Enter or {shortcut})", { shortcut })
                          : t("Queue message for child agent (Enter)")
                      }
                      className={SEND_CTA_CLASS}
                    >
                      <ListPlus className="h-3.5 w-3.5" />
                      <span className={childAction === "queue" ? undefined : "sr-only"}>
                        {t("Queue")}
                      </span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={steerText.trim().length === 0 || sendingSteer}
                    onClick={() => void submitChildMessage("send")}
                    aria-label={t("Send message to child agent")}
                    className={SEND_CTA_CLASS}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span className="sr-only">{sendingSteer ? t("Sending...") : t("Send")}</span>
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
            {t("Provider-native subagent · managed by parent session (read-only)")}
          </span>
          {isNativeSnapshotMode ? (
            <span className="flex shrink-0 items-center gap-1 font-mono">
              <span className="tabular-nums">
                {t("Snapshot")}
                {inspectedChild.nativeLoading
                  ? ` · ${t("refreshing...")}`
                  : inspectedChild.nativeRefreshedAtMs !== null
                    ? ` · ${formatRelativeAge(inspectedChild.nativeRefreshedAtMs)}`
                    : ""}
              </span>
              <button
                type="button"
                disabled={inspectedChild.nativeLoading}
                aria-label={t("Refresh native child snapshot")}
                onClick={() => void refreshNativeChildWork().catch(() => undefined)}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            </span>
          ) : null}
        </footer>
      )}
    </aside>
  );
}

import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2Run,
} from "@hobotnica/contracts/cockpitWireTypes";
import { History, Layers } from "lucide-react";
import {
  Suspense,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { shallow } from "zustand/shallow";
import { useLanguage, useT } from "../i18n/index.ts";

import { type ForwardedShortcutEvent, type LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type AttentionScrollRestore } from "../state/cockpitStore.ts";
import {
  buildDelegationWaveLookups,
  isCapabilitiesLookupToolItem,
} from "../state/fleetDelegationFolding.ts";
import {
  groupFleetAgentsByWave,
  selectThreadFleet,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { localizeModelName, localizeOptionLabel } from "../state/modelDisplay.ts";
import { formatModelEffortLabel, resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectStickyTodoPlan } from "../state/threadSync.ts";
import { findAnchorElement, toScrollAnchor } from "../state/passageAnchor.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import {
  useFollowBottom,
  type PersistedScrollPosition,
  type ScrollAnchor,
} from "../state/useFollowBottom.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/timeline.css";
import { ReadingControls, ReadingMarker } from "./ReadingControls.tsx";
import { LIVE_ROW_LIMIT } from "../state/threadReading.ts";
import { useThreadChanges, useReadingBoundary } from "./threadChanges.ts";
import { CommandRow } from "./CommandRow.tsx";
import { scheduleWordsMarkdownPrefetch } from "./MarkdownContent.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import {
  QuoteInReplyContext,
  QuoteIntoContext,
  type QuoteInReplyContextValue,
  type QuoteIntoContextValue,
} from "./QuoteIntoDraft.tsx";
import type { QuoteTarget } from "./quoteExcerpt.ts";
import { useToolExpansion } from "./toolRowGrouping.ts";
import { RelatedThreadRow } from "./TimelineSourceThread.tsx";
import { AssistantMessageRow, UserMessageRow } from "./timeline/TimelineMessageCard.tsx";
import {
  FailedToolOutputPreview,
  TurnLedgerRow,
  WorkLogGroupRow,
} from "./timeline/TimelineToolGroup.tsx";
import {
  batchDisplayEntries,
  buildDisplayEntries,
  classifyNarration,
  computePlanDeltaLabels,
  computeRecoveredFailureKeys,
  createEntryReuse,
  createLayoutSelector,
  createStableSelector,
  entryContainsRowKey,
  formatWorkedDuration,
  isFailedToolItem,
  resolveSpacingClass,
  sameDisplayEntry,
  type TimelineDisplayEntry,
  type ToolGroupEntry,
} from "./timeline/timelineRows.ts";

const DelegationWaveCard = retryableLazy(() =>
  import("./DelegationWaveCard.tsx").then((mod) => ({ default: mod.DelegationWaveCard })),
);

const TimelineFindBar = retryableLazy(() =>
  import("./TimelineFindBar.tsx").then((mod) => ({ default: mod.TimelineFindBar })),
);

const RESTORE_PAGE_LIMIT = 4;
const BASE_STREAM_SIDE_PADDING_PX = 16;

export interface TimelineProps {
  readonly threadId: string;
  readonly fleetVisible?: boolean;
  readonly rightColumnVisible?: boolean;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  /** Drafts of other open threads that assistant prose may be quoted into; the parent scopes them. */
  readonly quoteTargets?: ReadonlyArray<QuoteTarget> | undefined;
  /** Focuses the composer a quote went into. Without it, this timeline offers no quoting. */
  readonly onQuoteTarget?: ((threadId: string) => void) | undefined;
  readonly findOpen?: boolean | undefined;
  readonly findFocusNonce?: number | undefined;
  readonly onCloseFind?: (() => void) | undefined;
  readonly onOpenAllThreadsSearch?: (() => void) | undefined;
}

const DeferredWorkDivider = memo(function DeferredWorkDivider({
  itemCount,
  loading,
  onExpand,
}: {
  readonly itemCount: number;
  readonly loading: boolean;
  readonly onExpand: () => void;
}) {
  const t = useT("timeline");
  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
      <button
        type="button"
        disabled={loading}
        onClick={onExpand}
        className="tabular-nums inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-2xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
      >
        <Layers className="h-3 w-3" />
        {loading
          ? t("Loading tool activity...")
          : t("Show {count} collapsed work steps", { count: itemCount })}
      </button>
      <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
    </div>
  );
});

const TimelineRow = memo(function TimelineRow({
  reveal,
  threadId,
  anchorKey,
  onToolExpansion,
  row,
  projectRoot,
  providerColorVar,
  providerSwitchLabel,
  isLatestAnswer,
  recoveredFailure,
  showRawDelegationTools,
  isNarration,
  workedDuration,
  planDeltaLabel,
  spacingClass,
  loadingDeferred,
  onJumpToPlan,
  onExpandDeferredWork,
  onOpenImage,
  onForwardedShortcut,
}: {
  readonly threadId: string;
  readonly anchorKey: string;
  readonly onToolExpansion: (key: string, expanded: boolean) => void;
  readonly row: WireOrchestrationV2ProjectedTurnItem;
  readonly projectRoot: string | null;
  readonly providerColorVar: string;
  readonly providerSwitchLabel?: string | null | undefined;
  readonly isLatestAnswer?: boolean | undefined;
  readonly reveal: boolean;
  readonly recoveredFailure?: boolean | undefined;
  readonly showRawDelegationTools: boolean;
  readonly isNarration: boolean;
  readonly workedDuration: string | null;
  readonly planDeltaLabel?: string | undefined;
  readonly spacingClass: string;
  readonly loadingDeferred: boolean;
  readonly onJumpToPlan: () => void;
  readonly onExpandDeferredWork: (cursor: string, sourceItemId: string) => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}) {
  const [commandExpanded, setCommandExpanded] = useState(false);
  const deferred = row.item.deferredWork;
  const owningThreadId = row.sourceThreadId || row.item.threadId || threadId;
  const isCompletedCapabilitiesLookup =
    !showRawDelegationTools &&
    row.item.status === "completed" &&
    isCapabilitiesLookupToolItem(row.item);
  const isMessageRow = row.item.type === "user_message" || row.item.type === "assistant_message";
  const intrinsicClass = isMessageRow ? "timeline-item-message" : "timeline-item";
  const showFailedPreview =
    !commandExpanded &&
    !recoveredFailure &&
    (row.item.type === "command_execution" || row.item.type === "dynamic_tool") &&
    isFailedToolItem(row.item);

  return (
    <div
      data-scroll-anchor={anchorKey}
      tabIndex={row.item.type === "user_message" ? -1 : undefined}
      className={`${intrinsicClass} space-y-1.5 ${spacingClass}`.trim()}
    >
      {deferred !== undefined ? (
        <DeferredWorkDivider
          itemCount={deferred.itemCount}
          loading={loadingDeferred}
          onExpand={() => onExpandDeferredWork(deferred.cursor, row.sourceItemId)}
        />
      ) : null}

      {row.item.type === "user_message" ? (
        <UserMessageRow
          threadId={threadId}
          reveal={reveal}
          item={row.item}
          onOpenImage={onOpenImage}
        />
      ) : row.item.type === "assistant_message" ? (
        <AssistantMessageRow
          threadId={threadId}
          item={row.item}
          projectRoot={projectRoot}
          providerColorVar={providerColorVar}
          providerSwitchLabel={providerSwitchLabel}
          isLatestAnswer={isLatestAnswer}
          isNarration={isNarration}
          workedDuration={workedDuration}
          onOpenImage={onOpenImage}
        />
      ) : (
        <>
          <RelatedThreadRow item={row.item}>
            <CommandRow
              threadId={owningThreadId}
              sourceThreadId={row.sourceThreadId}
              item={row.item}
              projectRoot={projectRoot}
              recoveredFailure={recoveredFailure}
              onExpandedChange={(expanded) => {
                setCommandExpanded(expanded);
                onToolExpansion(anchorKey, expanded);
              }}
              subtle={isCompletedCapabilitiesLookup}
              showRawToolName={showRawDelegationTools}
              planDeltaLabel={planDeltaLabel}
              onJumpToPlan={row.item.type === "todo_list" ? onJumpToPlan : undefined}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          </RelatedThreadRow>
          {showFailedPreview ? (
            <FailedToolOutputPreview threadId={owningThreadId} item={row.item} />
          ) : null}
        </>
      )}
    </div>
  );
});

const EMPTY_QUOTE_TARGETS: ReadonlyArray<QuoteTarget> = [];

function sameQuoteTargets(
  previous: ReadonlyArray<QuoteTarget>,
  next: ReadonlyArray<QuoteTarget>,
): boolean {
  return (
    previous.length === next.length &&
    previous.every((target, index) => shallow(target, next[index]))
  );
}

const TimelineRowBatch = memo(
  function TimelineRowBatch({
    entries,
    liveTail,
    marker,
    firstSpacing,
    renderEntry,
  }: {
    readonly entries: ReadonlyArray<TimelineDisplayEntry>;
    readonly liveTail: WireOrchestrationV2ProjectedTurnItem | undefined;
    readonly marker: { readonly key: string; readonly node: ReactNode } | undefined;
    readonly firstSpacing: string;
    readonly renderEntry: (entry: TimelineDisplayEntry, spacingClass: string) => ReactNode;
  }) {
    const children = entries.map((entry, index) =>
      renderEntry(
        liveTail && index === entries.length - 1 && entry.kind === "row"
          ? { ...entry, row: liveTail }
          : entry,
        index === 0 ? firstSpacing : resolveSpacingClass(entry, entries[index - 1]),
      ),
    );
    if (marker)
      children.splice(
        entries.findIndex((entry) => entry.key === marker.key),
        0,
        marker.node,
      );
    return children;
  },
  (previous, next) =>
    previous.marker === next.marker &&
    previous.renderEntry === next.renderEntry &&
    previous.firstSpacing === next.firstSpacing &&
    previous.liveTail === next.liveTail &&
    (previous.entries === next.entries ||
      (previous.entries.length === next.entries.length &&
        previous.entries.every((entry, index) => sameDisplayEntry(entry, next.entries[index]!)))),
);

function readThreadScrollPosition(threadId: string): PersistedScrollPosition | null {
  return useCockpitStore.getState().scrollByThreadId[threadId] ?? null;
}

function persistThreadScrollPosition(threadId: string, position: PersistedScrollPosition): void {
  useCockpitStore.getState().setThreadScrollPosition(
    threadId,
    position.anchor === undefined
      ? { scrollTop: position.scrollTop, followBottom: position.followBottom }
      : {
          scrollTop: position.scrollTop,
          followBottom: position.followBottom,
          anchor: toScrollAnchor(position.anchor),
        },
  );
}

function consumeTimelineRestore(restore: AttentionScrollRestore): void {
  useCockpitStore.getState().consumeAttentionScrollRestore("timeline", restore);
}

const paneFindRanges = new Map<Element, ReadonlyArray<Range>>();

/** The highlight registry is document-wide, so every pane's ranges share one entry. */
function publishPaneFindRanges(pane: Element, ranges: ReadonlyArray<Range>): void {
  if (ranges.length === 0) paneFindRanges.delete(pane);
  else paneFindRanges.set(pane, ranges);
  if (typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return;
  const all = [...paneFindRanges.values()].flat();
  if (all.length === 0) CSS.highlights.delete("pane-find");
  else CSS.highlights.set("pane-find", new Highlight(...all));
}

export const Timeline = memo(function Timeline({
  threadId,
  fleetVisible = false,
  rightColumnVisible,
  onOpenImage,
  onForwardedShortcut,
  quoteTargets,
  onQuoteTarget,
  findOpen = false,
  findFocusNonce = 0,
  onCloseFind,
  onOpenAllThreadsSearch,
}: TimelineProps) {
  const t = useT("timeline");
  const scrollRestore = useCockpitStore((state) => state.attentionScrollRestores.timeline);
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
  const hasMoreHistory = useCockpitStore((state) => rootSession(state, threadId).hasMoreHistory);
  const historyCursor = useCockpitStore((state) => rootSession(state, threadId).historyCursor);
  const loadingOlderHistory = useCockpitStore(
    (state) => rootSession(state, threadId).loadingOlderHistory,
  );
  const loadingDeferredWorkCursors = useCockpitStore(
    (state) => rootSession(state, threadId).loadingDeferredWorkCursors,
  );
  const activeThreadError = useCockpitStore((state) => rootSession(state, threadId).error);
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const childShellsById = useFleetChildShells(fleetAgents);
  const showRawDelegationTools = useCockpitStore((state) => state.uiPrefs.showRawDelegationTools);
  const toolGroupingMode = useCockpitStore((state) => state.toolGroupingMode);
  const effectiveGroupingMode = showRawDelegationTools ? "off" : toolGroupingMode;
  const narrativeFocus = effectiveGroupingMode !== "off";
  const foldFinishedTurns = effectiveGroupingMode === "turns";
  const projectRoot = useCockpitStore((state) => {
    const proj = rootSession(state, threadId).projection;
    if (!proj) return null;
    return (
      proj.thread.worktreePath ??
      state.shell.projectsById[proj.thread.projectId]?.workspaceRoot ??
      null
    );
  });
  const loadOlderHistory = useCockpitStore((state) => state.loadOlderHistory);
  const expandDeferredWork = useCockpitStore((state) => state.expandDeferredWork);
  const setRunControlBarExpanded = useCockpitStore((state) => state.setRunControlBarExpanded);

  const lastScrollbarGutterRef = useRef<number | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(LIVE_ROW_LIMIT);
  const [initialPosition] = useState(() => readThreadScrollPosition(threadId));
  const [revealed, setRevealed] = useState<{
    readonly restore: AttentionScrollRestore | undefined;
    readonly anchor?: ScrollAnchor;
  }>();
  const [attempts, setAttempts] = useState<{
    readonly restore: AttentionScrollRestore | undefined;
    readonly cursors: readonly string[];
  }>();
  const [pendingReveal, setPendingReveal] = useState<{
    readonly fromKey: string;
    readonly sawLoading: boolean;
  } | null>(null);
  const { expandedTools, onToolExpansion } = useToolExpansion();
  const [jumpRowKey, setJumpRowKey] = useState<string | null>(null);
  const [activeFindMatch, setActiveFindMatch] = useState<{
    readonly rowKey: string;
    readonly query: string;
  } | null>(null);
  const findRevealRowKey = findOpen ? (jumpRowKey ?? activeFindMatch?.rowKey ?? null) : null;
  const handleActiveMatchChange = useCallback((match: typeof activeFindMatch) => {
    setJumpRowKey(null);
    setActiveFindMatch(match);
  }, []);
  const changes = useThreadChanges(threadId);
  const boundaryKey = changes?.firstKey;
  const groupingStops = useMemo(() => {
    if (!boundaryKey) return expandedTools;
    const stops = new Set(expandedTools);
    stops.add("tool-group:" + boundaryKey);
    return stops;
  }, [boundaryKey, expandedTools]);
  const [toolGroups] = useState(
    () => new WeakMap<WireOrchestrationV2ProjectedTurnItem, ToolGroupEntry>(),
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prefetches the lazy Markdown renderer during browser idle time and cancels the schedule on unmount
  useEffect(scheduleWordsMarkdownPrefetch, []);

  const syncScrollbarGutter = useCallback((el: HTMLDivElement) => {
    const gutter = Math.max(0, (el.offsetWidth - el.clientWidth) / 2);
    if (lastScrollbarGutterRef.current === gutter) return;
    lastScrollbarGutterRef.current = gutter;
    const sidePadding = Math.max(0, BASE_STREAM_SIDE_PADDING_PX - gutter);
    el.style.paddingLeft = `${sidePadding}px`;
    el.style.paddingRight = `${sidePadding}px`;
  }, []);

  const visibleRows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> =
    projection?.visibleTurnItems ?? [];
  const providerColorVar = resolveProviderVisualMeta(
    projection?.thread.modelSelection.instanceId ?? projection?.thread.providerInstanceId,
  ).colorVar;

  const [keepRuns] = useState(() =>
    createStableSelector<ReadonlyMap<string, WireOrchestrationV2Run>>(shallow),
  );
  const runsById = useMemo(
    () => keepRuns(new Map((projection?.runs ?? []).map((run) => [run.id, run]))),
    [keepRuns, projection?.runs],
  );

  const fleetWaves = useMemo(
    () => groupFleetAgentsByWave(fleetAgents, "all", childShellsById),
    [childShellsById, fleetAgents],
  );

  const delegationWaveLookups = useMemo(() => buildDelegationWaveLookups(fleetWaves), [fleetWaves]);

  const waveByTurnItemId = useMemo(() => {
    const byTurnItemId = new Map<string, FleetWaveGroup>();
    for (const wave of fleetWaves) {
      for (const agent of wave.agents) {
        if (agent.turnItemId !== null) {
          byTurnItemId.set(agent.turnItemId, wave);
        }
      }
    }
    return byTurnItemId;
  }, [fleetWaves]);

  const [selectLayout] = useState(createLayoutSelector);
  const layoutRows = useMemo(() => selectLayout(visibleRows), [selectLayout, visibleRows]);
  const planDeltaByKey = useMemo(() => computePlanDeltaLabels(layoutRows, t), [layoutRows, t]);

  const narrationKeys = useMemo(() => classifyNarration(layoutRows), [layoutRows]);
  const [keepRecoveredKeys] = useState(() => createStableSelector<ReadonlySet<string>>(shallow));
  const recoveredFailureKeys = useMemo(
    () => keepRecoveredKeys(computeRecoveredFailureKeys(layoutRows, runsById)),
    [keepRecoveredKeys, layoutRows, runsById],
  );
  const language = useLanguage();
  const composerT = useT("composer");

  const [keepSwitchLabels] = useState(() =>
    createStableSelector<ReadonlyMap<string, string>>(shallow),
  );
  const { latestAnswerKey, providerSwitchLabelByKey } = useMemo(() => {
    let latest: string | null = null;
    const switchLabels = new Map<string, string>();
    let previousProviderKey: string | null = null;

    for (const row of layoutRows) {
      if (row.item.type !== "assistant_message") continue;
      const key = `${row.sourceThreadId}:${row.sourceItemId}`;
      if (narrationKeys.has(key)) continue;
      latest = key;
      const run = row.item.runId !== null ? runsById.get(row.item.runId) : undefined;
      if (!run) continue;
      const selection = run.modelSelection;
      const nextKey = `${selection.instanceId}:${selection.model}`;
      if (previousProviderKey !== null && previousProviderKey !== nextKey) {
        const modelLabel = localizeModelName(selection.model, language);
        const rawEffort = formatModelEffortLabel(null, selection.model, selection.options);
        const effortLabel = rawEffort ? localizeOptionLabel(rawEffort, composerT) : null;
        switchLabels.set(key, effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel);
      }
      previousProviderKey = nextKey;
    }

    return { latestAnswerKey: latest, providerSwitchLabelByKey: keepSwitchLabels(switchLabels) };
  }, [composerT, keepSwitchLabels, language, layoutRows, narrationKeys, runsById]);

  const [reuseEntries] = useState(createEntryReuse);
  const displayEntries = useMemo<ReadonlyArray<TimelineDisplayEntry>>(
    () =>
      reuseEntries(
        buildDisplayEntries({
          layoutRows,
          waveByTurnItemId,
          delegationWaveLookups,
          narrationKeys,
          planDeltaByKey,
          recoveredFailureKeys,
          runsById,
          groupingStops,
          showRawDelegationTools,
          narrativeFocus,
          foldFinishedTurns,
          toolGroups,
        }),
      ),
    [
      delegationWaveLookups,
      foldFinishedTurns,
      groupingStops,
      narrationKeys,
      narrativeFocus,
      planDeltaByKey,
      recoveredFailureKeys,
      reuseEntries,
      runsById,
      showRawDelegationTools,
      toolGroups,
      layoutRows,
      waveByTurnItemId,
    ],
  );

  const marker = useMemo(() => {
    if (!changes) return;
    const index = displayEntries.findIndex((entry) => entryContainsRowKey(entry, changes.firstKey));
    const entry = displayEntries[index];
    if (!entry) return;
    return {
      index,
      key: entry.key,
      node: <ReadingMarker key="change-marker" id={threadId} changes={changes} />,
    };
  }, [changes, displayEntries, threadId]);

  const firstRow = visibleRows[0];
  const lastRow = visibleRows.at(-1);
  const lastRowTextLength =
    lastRow?.item.type === "assistant_message" || lastRow?.item.type === "reasoning"
      ? lastRow.item.text.length
      : 0;
  const firstRowKey = firstRow ? `${firstRow.sourceThreadId}:${firstRow.sourceItemId}` : "";
  const contentSignature =
    projection === null
      ? ""
      : `${displayEntries.length}:${visibleRows.length}:${firstRowKey}:${lastRow?.sourceThreadId ?? ""}:${lastRow?.sourceItemId ?? ""}:${lastRow?.item.updatedAt ?? ""}:${lastRowTextLength}:${projection.updatedAt}`;

  const pendingRestore = scrollRestore?.key === threadId ? scrollRestore : undefined;
  const restoring = !revealed || (pendingRestore && revealed.restore !== pendingRestore);
  const position = pendingRestore?.position ?? initialPosition;
  const anchorKey =
    restoring && position?.followBottom === false ? position.anchor?.itemKey : undefined;
  const anchorIndex =
    anchorKey === undefined
      ? -1
      : displayEntries.findIndex((entry) => entryContainsRowKey(entry, anchorKey));
  const attempted = attempts && attempts.restore === pendingRestore ? attempts.cursors : [];
  const waitingForAnchor =
    projection !== null &&
    anchorKey !== undefined &&
    anchorIndex < 0 &&
    historyCursor !== null &&
    hasMoreHistory &&
    (loadingOlderHistory ||
      (attempted.length < RESTORE_PAGE_LIMIT && !attempted.includes(historyCursor)));

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches one history page per cursor until the saved row appears or the user takes over
  useEffect(() => {
    if (!waitingForAnchor || historyCursor === null) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      const current = rootSession(useCockpitStore.getState(), threadId);
      if (
        controller.signal.aborted ||
        current.threadId !== threadId ||
        current.historyCursor !== historyCursor
      ) {
        return;
      }
      setAttempts((previous) => ({
        restore: pendingRestore,
        cursors: [
          ...(previous && previous.restore === pendingRestore ? previous.cursors : []),
          historyCursor,
        ],
      }));
      if (!current.loadingOlderHistory)
        void loadOlderHistory(controller.signal, threadId).catch(() => undefined);
    });
    return () => controller.abort();
  }, [historyCursor, loadOlderHistory, pendingRestore, threadId, waitingForAnchor]);

  const cancelRestore = () => {
    setRevealed({ restore: pendingRestore });
    if (pendingRestore) consumeTimelineRestore(pendingRestore);
  };

  // Render the restored anchor before useFollowBottom positions the viewport.
  if (projection !== null && !waitingForAnchor && restoring) {
    const entry = displayEntries[anchorIndex];
    // An offset inside expanded output can be taller than the entire collapsed group.
    setRevealed({
      restore: pendingRestore,
      ...(entry && entry.key !== anchorKey && { anchor: { itemKey: entry.key, offsetPx: 0 } }),
    });
    if (anchorIndex >= 0 && anchorIndex < displayEntries.length - visibleLimit) {
      setVisibleLimit(displayEntries.length - anchorIndex);
    }
  }

  const windowStart = Math.max(0, displayEntries.length - visibleLimit);
  // Loaded history lands above the live window; widen it in the same render so prepended rows are not hidden.
  if (pendingReveal !== null) {
    if (firstRowKey !== pendingReveal.fromKey) {
      setPendingReveal(null);
      if (windowStart > 0) setVisibleLimit(displayEntries.length);
    } else if (loadingOlderHistory !== pendingReveal.sawLoading) {
      setPendingReveal(loadingOlderHistory ? { ...pendingReveal, sawLoading: true } : null);
    }
  }

  const nearTopRef = useRef<(atTop: boolean) => boolean>(() => false);
  const handleNearTop = useCallback((atTop: boolean) => nearTopRef.current(atTop), []);
  const follow = useFollowBottom({
    scopeKey: threadId,
    attentionScope: `timeline:${threadId}`,
    scrollRestore: pendingRestore,
    restoreAnchor: revealed?.anchor,
    onScrollRestored: consumeTimelineRestore,
    contentSignature,
    topSignature: `${firstRowKey}:${visibleLimit}`,
    ready: projection !== null && !waitingForAnchor,
    onCancelRestore: waitingForAnchor ? cancelRestore : undefined,
    readPersistedScroll: readThreadScrollPosition,
    onPersistScroll: persistThreadScrollPosition,
    onMeasure: syncScrollbarGutter,
    onNearTop: handleNearTop,
  });

  const { jumpToLatest } = follow;
  const readingFollow = {
    ...follow,
    jumpToLatest: () => {
      jumpToLatest();
      setVisibleLimit(LIVE_ROW_LIMIT);
    },
  };

  // Sliding the live window while reading can evict the anchor before scroll compensation runs.
  const [readingStart, setReadingStart] = useState<number | null>(null);
  const heldStart = follow.showJumpLatest
    ? Math.min(readingStart ?? windowStart, windowStart)
    : null;
  if (heldStart !== readingStart) setReadingStart(heldStart);
  const hiddenCount = heldStart ?? windowStart;
  const { scrollerRef, contentRef, handleScroll, handleKeyDown, captureScrollBaseline } = follow;
  useReadingBoundary(
    threadId,
    visibleRows,
    scrollerRef,
    projection !== null && !waitingForAnchor,
    follow.showJumpLatest,
    changes,
  );

  const handleShowEarlier = useCallback(() => {
    if (hiddenCount === 0 || scrollerRef.current === null) return;
    captureScrollBaseline();
    startTransition(() => {
      setVisibleLimit((limit) =>
        Math.max(limit, displayEntries.length - hiddenCount + LIVE_ROW_LIMIT),
      );
    });
  }, [captureScrollBaseline, displayEntries.length, hiddenCount, scrollerRef]);

  const handleLoadOlder = useCallback(() => {
    setPendingReveal({ fromKey: firstRowKey, sawLoading: false });
    captureScrollBaseline();
    void loadOlderHistory(undefined, threadId).catch(() => undefined);
  }, [captureScrollBaseline, firstRowKey, loadOlderHistory, threadId]);

  const loadNearTop = useCallback(
    (atTop: boolean) => {
      if (hiddenCount > 0) {
        if (atTop) handleShowEarlier();
        return false;
      }
      const session = rootSession(useCockpitStore.getState(), threadId);
      // Find keeps its matches still, and after a failure only the button tries again.
      if (
        findOpen ||
        session.threadId !== threadId ||
        session.error !== null ||
        !session.hasMoreHistory ||
        session.historyCursor === null ||
        session.loadingOlderHistory
      ) {
        return false;
      }
      handleLoadOlder();
      return true;
    },
    [findOpen, handleLoadOlder, handleShowEarlier, hiddenCount, threadId],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps the stable onNearTop callback pointed at the latest history handler
  useLayoutEffect(() => {
    nearTopRef.current = loadNearTop;
  }, [loadNearTop]);

  const handleExpandDeferredWork = useCallback(
    (cursor: string, sourceItemId: string) => {
      void expandDeferredWork(cursor, sourceItemId, threadId).catch(() => undefined);
    },
    [expandDeferredWork, threadId],
  );

  // The Synaptic plan strip and the run control bar both expand from this flag, so jumps work in either.
  const handleJumpToPlan = useCallback(() => {
    const current = rootSession(useCockpitStore.getState(), threadId).projection;
    if (selectStickyTodoPlan(current) !== null) setRunControlBarExpanded(threadId, true);
  }, [setRunControlBarExpanded, threadId]);

  const effectiveRightColumnVisible = rightColumnVisible ?? fleetVisible;
  // The parent rebuilds its targets on every shell update; equal ones must not reach each reply.
  const [keepTargets] = useState(() => createStableSelector(sameQuoteTargets));
  const stableTargets = useMemo(
    () => keepTargets(quoteTargets ?? EMPTY_QUOTE_TARGETS),
    [keepTargets, quoteTargets],
  );
  const quoteContext = useMemo<QuoteIntoContextValue | null>(
    () =>
      stableTargets.length > 0 && onQuoteTarget !== undefined
        ? { sourceThreadId: threadId, targets: stableTargets, onQuoteTarget }
        : null,
    [onQuoteTarget, stableTargets, threadId],
  );
  const replyContext = useMemo<QuoteInReplyContextValue | null>(
    () => (onQuoteTarget === undefined ? null : { threadId, onQuoteTarget }),
    [onQuoteTarget, threadId],
  );

  const resolveRowProviderColorVar = useCallback(
    (row: WireOrchestrationV2ProjectedTurnItem): string => {
      const run = row.item.runId !== null ? runsById.get(row.item.runId) : undefined;
      if (run) {
        return resolveProviderVisualMeta(run.modelSelection.instanceId).colorVar;
      }
      return providerColorVar;
    },
    [providerColorVar, runsById],
  );

  const renderNonLedgerEntry = useCallback(
    (
      entry: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
      spacingClass: string,
      focusedRowKey: string | null = null,
    ): ReactNode => {
      if (entry.kind === "wave") {
        return (
          <div
            key={entry.key}
            data-scroll-anchor={entry.key}
            className={`timeline-item space-y-1.5 ${spacingClass}`.trim()}
          >
            <PanelErrorBoundary panelName={t("Delegation Wave")} inline={true}>
              <Suspense fallback={null}>
                <DelegationWaveCard
                  threadId={threadId}
                  wave={entry.wave}
                  fleetVisible={effectiveRightColumnVisible}
                  foldedDelegationTools={entry.foldedDelegationTools}
                />
              </Suspense>
            </PanelErrorBoundary>
            {entry.deferredRows.map((deferredRow) => {
              const deferred = deferredRow.item.deferredWork;
              if (deferred === undefined) return null;
              const loadingDeferred = loadingDeferredWorkCursors[deferred.cursor] === true;
              return (
                <DeferredWorkDivider
                  key={`deferred:${deferredRow.sourceThreadId}:${deferredRow.sourceItemId}`}
                  itemCount={deferred.itemCount}
                  loading={loadingDeferred}
                  onExpand={() =>
                    handleExpandDeferredWork(deferred.cursor, deferredRow.sourceItemId)
                  }
                />
              );
            })}
          </div>
        );
      }

      if (entry.kind === "tool_group") {
        const updatedAt = entry.rows.reduce(
          (newest, { item }) => (item.updatedAt > newest ? item.updatedAt : newest),
          "",
        );
        const groupMatchesFocus =
          focusedRowKey !== null &&
          entry.rows.some((r) => `${r.sourceThreadId}:${r.sourceItemId}` === focusedRowKey);
        return (
          <PanelErrorBoundary
            key={entry.key}
            panelName={t("Tool group")}
            inline={true}
            resetKey={updatedAt}
          >
            <WorkLogGroupRow
              threadId={threadId}
              anchorKey={entry.key}
              onToolExpansion={onToolExpansion}
              rows={entry.rows}
              projectRoot={projectRoot}
              providerColorVar={resolveRowProviderColorVar(entry.rows[0]!)}
              planDeltaLabels={entry.planDeltaLabels}
              recoveredFailureKeys={recoveredFailureKeys}
              forceExpanded={groupMatchesFocus}
              spacingClass={spacingClass}
              onJumpToPlan={handleJumpToPlan}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          </PanelErrorBoundary>
        );
      }

      const { row, isNarration } = entry;
      const deferred = row.item.deferredWork;
      const loadingDeferred =
        deferred !== undefined && loadingDeferredWorkCursors[deferred.cursor] === true;
      const workedDuration =
        row.item.type === "assistant_message" && !isNarration
          ? formatWorkedDuration(
              row.item,
              row.item.runId !== null ? (runsById.get(row.item.runId) ?? null) : null,
              t,
            )
          : null;

      return (
        <PanelErrorBoundary
          key={entry.key}
          panelName={t("Message")}
          inline={true}
          resetKey={row.item.updatedAt}
        >
          <TimelineRow
            threadId={threadId}
            anchorKey={entry.key}
            onToolExpansion={onToolExpansion}
            row={row}
            projectRoot={projectRoot}
            providerColorVar={resolveRowProviderColorVar(row)}
            providerSwitchLabel={providerSwitchLabelByKey.get(entry.key) ?? null}
            reveal={entry.key === focusedRowKey}
            isLatestAnswer={entry.key === latestAnswerKey}
            recoveredFailure={recoveredFailureKeys.has(entry.key)}
            showRawDelegationTools={showRawDelegationTools}
            isNarration={isNarration}
            workedDuration={workedDuration}
            planDeltaLabel={entry.planDeltaLabel}
            spacingClass={spacingClass}
            loadingDeferred={loadingDeferred}
            onJumpToPlan={handleJumpToPlan}
            onExpandDeferredWork={handleExpandDeferredWork}
            onOpenImage={onOpenImage}
            onForwardedShortcut={onForwardedShortcut}
          />
        </PanelErrorBoundary>
      );
    },
    [
      effectiveRightColumnVisible,
      onToolExpansion,
      handleExpandDeferredWork,
      handleJumpToPlan,
      latestAnswerKey,
      loadingDeferredWorkCursors,
      onForwardedShortcut,
      onOpenImage,
      projectRoot,
      providerSwitchLabelByKey,
      recoveredFailureKeys,
      resolveRowProviderColorVar,
      runsById,
      showRawDelegationTools,
      t,
      threadId,
    ],
  );

  const renderLedgerChild = useCallback(
    (
      child: Exclude<TimelineDisplayEntry, { kind: "turn_ledger" }>,
      childSpacing: string,
      focusedRowKey: string | null,
    ) => renderNonLedgerEntry(child, childSpacing, findRevealRowKey ?? focusedRowKey),
    [findRevealRowKey, renderNonLedgerEntry],
  );

  const renderEntry = useCallback(
    (entry: TimelineDisplayEntry, spacingClass: string): ReactNode => {
      if (entry.kind === "turn_ledger") {
        const ledgerMatchesFind =
          findRevealRowKey !== null && entryContainsRowKey(entry, findRevealRowKey);
        return (
          <PanelErrorBoundary key={entry.key} panelName={t("Turn summary")} inline={true}>
            <TurnLedgerRow
              anchorKey={entry.key}
              entry={entry}
              onToolExpansion={onToolExpansion}
              recoveredFailureKeys={recoveredFailureKeys}
              forceExpanded={ledgerMatchesFind}
              spacingClass={spacingClass}
              renderChildEntry={renderLedgerChild}
            />
          </PanelErrorBoundary>
        );
      }
      return renderNonLedgerEntry(entry, spacingClass, findRevealRowKey);
    },
    [
      findRevealRowKey,
      onToolExpansion,
      recoveredFailureKeys,
      renderLedgerChild,
      renderNonLedgerEntry,
      t,
    ],
  );

  const scrollToRowKey = useCallback(
    (rowKey: string, focusRow = false) => {
      const container = contentRef.current;
      if (!container) return;
      const directEl = findAnchorElement(container, rowKey);
      const targetEl =
        directEl ??
        (() => {
          const containing = displayEntries.find((entry) => entryContainsRowKey(entry, rowKey));
          return containing ? findAnchorElement(container, containing.key) : null;
        })();
      if (!targetEl) return;
      targetEl.scrollIntoView?.({ block: "center" });
      if (focusRow && targetEl instanceof HTMLElement) {
        targetEl.focus({ preventScroll: true });
      }
    },
    [contentRef, displayEntries],
  );

  const findJumpRafRef = useRef<number | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels a pending browser requestAnimationFrame handle on unmount
  useEffect(
    () => () => {
      if (findJumpRafRef.current !== null) {
        cancelAnimationFrame(findJumpRafRef.current);
        findJumpRafRef.current = null;
      }
    },
    [],
  );

  const handleFindJumpToRow = useCallback(
    (rowKey: string) => {
      const entryIndex = displayEntries.findIndex((entry) => entryContainsRowKey(entry, rowKey));
      if (entryIndex >= 0 && entryIndex < displayEntries.length - visibleLimit) {
        setVisibleLimit(displayEntries.length - entryIndex);
      }
      setJumpRowKey(rowKey);
      if (findJumpRafRef.current !== null) {
        cancelAnimationFrame(findJumpRafRef.current);
      }
      findJumpRafRef.current = requestAnimationFrame(() => {
        findJumpRafRef.current = null;
        scrollToRowKey(rowKey, false);
      });
    },
    [displayEntries, scrollToRowKey, visibleLimit],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- applies non-invasive CSS Custom Highlight API + row outline attribute for active in-pane Find match without re-rendering settled batches
  useLayoutEffect(() => {
    const container = contentRef.current;
    if (!container || activeFindMatch === null) return;

    const containing = displayEntries.find((entry) =>
      entryContainsRowKey(entry, activeFindMatch.rowKey),
    );
    const rowEl =
      findAnchorElement(container, activeFindMatch.rowKey) ??
      (containing ? findAnchorElement(container, containing.key) : null);
    if (!rowEl) return;

    rowEl.setAttribute("data-find-active", "true");

    if (activeFindMatch.query.length > 0) {
      const needle = activeFindMatch.query.toLowerCase();
      const ranges: Range[] = [];
      const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null && ranges.length < 64) {
        const text = node.textContent ?? "";
        const lower = text.toLowerCase();
        let pos = lower.indexOf(needle);
        // Case conversion can expand one UTF-16 unit into several (İ becomes i + combining dot).
        const offsets: number[] = [];
        if (pos !== -1 && lower.length !== text.length) {
          for (let i = 0; i < text.length; i++) {
            const width = text.charAt(i).toLowerCase().length;
            for (let j = 0; j < width; j++) offsets.push(i);
          }
        }
        while (pos !== -1 && ranges.length < 64) {
          const last = pos + needle.length - 1;
          const start = offsets[pos] ?? pos;
          const end = (offsets[last] ?? last) + 1;
          if (start < end && end <= text.length) {
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, end);
            ranges.push(range);
          }
          pos = lower.indexOf(needle, last + 1);
        }
        node = walker.nextNode();
      }
      publishPaneFindRanges(container, ranges);
    }

    return () => {
      rowEl.removeAttribute("data-find-active");
      publishPaneFindRanges(container, []);
    };
  }, [activeFindMatch, contentRef, displayEntries]);

  const promptJumpRafRef = useRef<number | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels any pending Alt+Up/Down focus jump on unmount
  useEffect(
    () => () => {
      if (promptJumpRafRef.current !== null) {
        cancelAnimationFrame(promptJumpRafRef.current);
        promptJumpRafRef.current = null;
      }
    },
    [],
  );

  // Alt+Up / Alt+Down steps cleanly prompt-to-prompt inside the focused timeline.
  const handleTimelineKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        const scroller = scrollerRef.current;
        const container = contentRef.current;
        if (!scroller || !container) return;
        const userKeys = displayEntries
          .filter((entry) => entry.kind === "row" && entry.row.item.type === "user_message")
          .map((entry) => entry.key);
        if (userKeys.length === 0) return;

        event.preventDefault();
        event.stopPropagation();

        const up = event.key === "ArrowUp";
        const focused = document.activeElement?.closest<HTMLElement>("[data-scroll-anchor]");
        const index = userKeys.indexOf(focused?.dataset.scrollAnchor ?? "");
        let targetKey: string | undefined;
        if (index >= 0 && focused && container.contains(focused)) {
          targetKey = userKeys[index + (up ? -1 : 1)] ?? userKeys[index];
        } else {
          const top = scroller.getBoundingClientRect().top + 16;
          const mounted = container.querySelectorAll<HTMLElement>(
            '[data-scroll-anchor][tabindex="-1"]',
          );
          for (const el of mounted) {
            const offset = el.getBoundingClientRect().top - top;
            if (up ? offset < -4 : offset > 8) {
              targetKey = el.dataset.scrollAnchor;
              if (!up) break;
            }
          }
          targetKey ??= up ? userKeys[0] : userKeys.at(-1);
        }

        if (targetKey) {
          const entryIndex = displayEntries.findIndex((entry) => entry.key === targetKey);
          if (entryIndex >= 0 && entryIndex < displayEntries.length - visibleLimit) {
            setVisibleLimit(displayEntries.length - entryIndex);
          }
          if (promptJumpRafRef.current !== null) {
            cancelAnimationFrame(promptJumpRafRef.current);
          }
          promptJumpRafRef.current = requestAnimationFrame(() => {
            promptJumpRafRef.current = null;
            const active = document.activeElement;
            const shouldFocus =
              active === null ||
              active === document.body ||
              Boolean(scrollerRef.current?.contains(active));
            scrollToRowKey(targetKey!, shouldFocus);
          });
        }
        return;
      }
      handleKeyDown(event);
    },
    [contentRef, displayEntries, handleKeyDown, scrollToRowKey, scrollerRef, visibleLimit],
  );

  const batches = useMemo(
    () => batchDisplayEntries(displayEntries, hiddenCount),
    [displayEntries, hiddenCount],
  );

  return (
    <QuoteInReplyContext.Provider value={replyContext}>
      <QuoteIntoContext.Provider value={quoteContext}>
        <div
          data-thread-timeline=""
          className="relative flex min-h-[min(160px,28vh)] flex-1 flex-col"
        >
          {findOpen && onCloseFind ? (
            <Suspense fallback={null}>
              <TimelineFindBar
                rows={visibleRows}
                focusNonce={findFocusNonce}
                hasMoreHistory={hasMoreHistory}
                loadingOlderHistory={loadingOlderHistory}
                onLoadOlderHistory={handleLoadOlder}
                onJumpToRow={handleFindJumpToRow}
                onActiveMatchChange={handleActiveMatchChange}
                onOpenAllThreadsSearch={onOpenAllThreadsSearch}
                onClose={() => {
                  setActiveFindMatch(null);
                  setJumpRowKey(null);
                  onCloseFind();
                }}
              />
            </Suspense>
          ) : null}
          <div
            ref={scrollerRef}
            onScroll={handleScroll}
            onKeyDown={handleTimelineKeyDown}
            tabIndex={0}
            role="region"
            aria-label={t("Thread history")}
            className="timeline-scroller min-h-0 flex-1 overflow-x-hidden overflow-y-auto scrollbar-gutter-both px-4 pt-4 pb-10"
          >
            <div ref={contentRef} className="mx-auto w-full max-w-[var(--stream-measure)]">
              {hasMoreHistory && hiddenCount === 0 ? (
                <div className="flex justify-center pb-3">
                  <button
                    type="button"
                    disabled={loadingOlderHistory}
                    onClick={handleLoadOlder}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                  >
                    <History className="h-3.5 w-3.5" />
                    {loadingOlderHistory
                      ? t("Loading earlier history...")
                      : t("Load earlier history")}
                  </button>
                </div>
              ) : null}

              {hiddenCount > 0 ? (
                <div className="flex justify-center pb-3">
                  <button
                    type="button"
                    onClick={handleShowEarlier}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-3 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    <History className="h-3.5 w-3.5" />
                    {t(
                      hiddenCount === 1
                        ? "Show earlier {count} item"
                        : "Show earlier {count} items",
                      {
                        count: hiddenCount,
                      },
                    )}
                  </button>
                </div>
              ) : null}

              {activeThreadError ? (
                <div
                  role="alert"
                  className="rounded-[var(--radius-card)] border border-[var(--status-failed)]/30 border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/40 px-3 py-2 text-xs break-words text-[var(--status-failed)]"
                >
                  {activeThreadError}
                </div>
              ) : null}
              {projection === null ? (
                activeThreadError ? null : (
                  <p role="status" className="py-6 text-center text-xs text-[var(--ink-muted)]">
                    {t("Synchronizing thread stream...")}
                  </p>
                )
              ) : visibleRows.length === 0 ? (
                <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
                  {t("No messages on this thread yet. Send a prompt below to start.")}
                </p>
              ) : (
                batches.map(({ key, entries, firstSpacing }) => (
                  <TimelineRowBatch
                    key={key}
                    entries={entries}
                    marker={
                      marker && entries.some((entry) => entry.key === marker.key)
                        ? marker
                        : undefined
                    }
                    liveTail={
                      layoutRows !== visibleRows && entries === batches.at(-1)?.entries
                        ? lastRow
                        : undefined
                    }
                    firstSpacing={firstSpacing}
                    renderEntry={renderEntry}
                  />
                ))
              )}
            </div>
          </div>

          {projection !== null && !waitingForAnchor ? (
            <ReadingControls changes={marker ? changes : null} follow={readingFollow} />
          ) : null}
        </div>
      </QuoteIntoContext.Provider>
    </QuoteInReplyContext.Provider>
  );
});

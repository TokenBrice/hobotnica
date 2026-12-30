import type { WireOrchestrationV2SubagentSummary } from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Columns2, Copy, PanelLeft, PanelLeftOpen, RotateCw, X } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useShallow } from "zustand/react/shallow";

import "../styles/synaptic-council.css";
import { useT, type Translator } from "../i18n/index.ts";
import {
  type ForwardedShortcutEvent,
  type LightboxImage,
  hasBlockingModal,
  isEditableElement,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildCouncilCompareDigest,
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  hasSplitVerdicts,
  type MarkdownHeadingAnchor,
} from "../state/councilCompareHelpers.ts";
import {
  computeCouncilRoundDelta,
  createCouncilMatrixBuilder,
  selectCouncilBlockerTargets,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
} from "../state/councilMatrix.ts";
import { councilBucketForHeading } from "../state/councilReport.ts";
import {
  getCouncilCacheGeneration,
  patchCouncilScopeMemory,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  subscribeCouncilScopeMemory,
  type CouncilViewMode,
  type SavedCouncilPassage,
  type SeatResultVersion,
} from "../state/councilSessionCache.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import {
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
} from "../state/fleetReducer.ts";
import { formatWaveLabel } from "../state/fleetWaveLabel.ts";
import { detectWorkingSetCollisions } from "../state/subagentDetails.ts";
import {
  useElementSize,
  useIsHalfTileViewport,
  useViewportWidth,
} from "../state/useElementSize.ts";
import { usePinnedSeatKeys } from "../state/usePinnedSeatKeys.ts";
import { cancelActiveVoiceCapture } from "../state/voiceBridge.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import {
  CouncilRawColumns,
  CouncilRawColumnsHeader,
  type ColumnLimitNotice,
} from "./council/CouncilRawColumns.tsx";
import { useCouncilColumnScroll } from "./council/useCouncilColumnScroll.ts";
import {
  hasReadableEvidence,
  isProjectedBlockerEntry,
  useCouncilReportHydration,
  type ResolvedCouncilSeat,
} from "./council/useCouncilReportHydration.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { CouncilHeroHeader, type CouncilRoundTabItem } from "./synaptic/CouncilHandoffParts.tsx";
import { useCopyFeedback } from "./useTimedFeedback.ts";

const CouncilVerdictMatrix = retryableLazy(() =>
  import("./synaptic/CouncilVerdictMatrix.tsx").then((mod) => ({
    default: mod.CouncilVerdictMatrix,
  })),
);

export interface CouncilCompareProps {
  readonly threadId: string;
  readonly defaultViewMode?: CouncilViewMode | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly isSidebarCollapsed?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

const VIEW_MODES: ReadonlyArray<CouncilViewMode> = ["observatory", "matrix", "columns"];
const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_AGENTS: ReadonlyArray<FleetAgentEntry> = [];
const SINGLE_COLUMN_MAX_WIDTH_PX = 780;
const TWO_COLUMN_MAX_WIDTH_PX = 1240;

function resolveMaxColumnsForWidth(widthPx: number): 1 | 2 | 3 {
  if (widthPx < SINGLE_COLUMN_MAX_WIDTH_PX) return 1;
  if (widthPx < TWO_COLUMN_MAX_WIDTH_PX) return 2;
  return 3;
}

function selectDefaultOpenEntries(
  entries: ReadonlyArray<FleetAgentEntry>,
  widthPx: number,
): ReadonlyArray<FleetAgentEntry> {
  const maxCols = resolveMaxColumnsForWidth(widthPx);
  const defaultTarget = widthPx >= 1536 ? 3 : 2;
  const defaultCount = Math.min(defaultTarget, maxCols, entries.length);
  // Rank initially projected blockers first; seeded open IDs keep columns stable on later updates.
  return entries
    .toSorted((a, b) => Number(isProjectedBlockerEntry(b)) - Number(isProjectedBlockerEntry(a)))
    .slice(0, defaultCount);
}

interface CompareScope {
  readonly kind: "pinned" | "wave" | "partial" | "mixed";
  readonly label: string;
}

/** Names exactly which seats are compared so pinned and wave scopes are never confused. */
function describeCompareScope(
  allAgents: ReadonlyArray<FleetAgentEntry>,
  entries: ReadonlyArray<FleetAgentEntry>,
  pinnedKeys: ReadonlyArray<string>,
  t: Translator,
): CompareScope | null {
  if (entries.length === 0) return null;
  const keys = new Set(entries.map((entry) => entry.key));
  const count =
    keys.size === 1
      ? t("{count} seat", { count: keys.size })
      : t("{count} seats", { count: keys.size });
  const pinned = new Set(pinnedKeys.filter((key) => allAgents.some((agent) => agent.key === key)));
  if (pinned.size >= 2 && pinned.size === keys.size && [...pinned].every((key) => keys.has(key))) {
    return { kind: "pinned", label: t("Pinned · {seats}", { seats: count }) };
  }
  const waveIds = new Set(entries.map((entry) => entry.waveId));
  if (waveIds.size > 1) {
    return {
      kind: "mixed",
      label: `${count} · ${t("{count} waves", { count: waveIds.size })}`,
    };
  }
  const wave = groupFleetAgentsByWave(allAgents, "all").find((group) => waveIds.has(group.waveId));
  if (wave === undefined) return { kind: "mixed", label: count };
  return wave.agents.length === keys.size
    ? { kind: "wave", label: `${formatWaveLabel(wave)} · ${count}` }
    : {
        kind: "partial",
        label: t("{selected} of {total} in {wave}", {
          selected: keys.size,
          total: wave.agents.length,
          wave: formatWaveLabel(wave),
        }),
      };
}

function resolveTopicKeyForColumnHeading(
  matrix: CouncilMatrixData,
  seatKey: string,
  headingKey: string,
): string | null {
  if (headingKey.length === 0) return null;
  for (const row of matrix.rows) {
    if (row.cellsBySeatKey[seatKey]?.sourceHeadingKey === headingKey) {
      return row.topicKey;
    }
  }
  for (const row of matrix.rows) {
    if (row.topicKey === headingKey) return row.topicKey;
    const rowAnchor = extractMarkdownHeadings(`## ${row.topicLabel}`)[0];
    if (rowAnchor !== undefined && findMatchingHeadingKey([rowAnchor], headingKey) !== null) {
      return row.topicKey;
    }
  }
  const bucket = councilBucketForHeading(headingKey);
  return matrix.rows.some((row) => row.topicKey === bucket) ? bucket : null;
}

export function CouncilCompare(props: CouncilCompareProps) {
  const generation = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    getCouncilCacheGeneration,
    getCouncilCacheGeneration,
  );
  return <CouncilSession key={`${generation}:${props.threadId}`} {...props} />;
}

function CouncilSession({
  threadId,
  defaultViewMode = "observatory",
  showNavToggle,
  isSidebarCollapsed = false,
  onOpenNav,
  onOpenImage,
}: CouncilCompareProps) {
  const t = useT("council");
  const fleetT = useT("fleet");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const subagentsCache = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId] ?? null,
  );
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === threadId ? state.activeThread.projection : null,
  );
  const compareSeatKeys = useCockpitStore(
    (state) => state.compareSeatKeysByThreadId[threadId] ?? EMPTY_STRINGS,
  );
  const pinnedKeys = usePinnedSeatKeys(threadId);
  const comparison = useCockpitStore((state) =>
    state.compareOrigin?.threadId === threadId ? state.compareOrigin : null,
  );
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const setSelectedWaveIdForThread = useCockpitStore((state) => state.setSelectedWaveIdForThread);
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  const [storedColumnNotice, setColumnNotice] = useState<ColumnLimitNotice | null>(null);
  const { copied: copiedDigest, copy } = useCopyFeedback(1_600);

  const sectionRef = useRef<HTMLElement | null>(null);
  const retryHydrationJumpRef = useRef<((seatId: string) => void) | null>(null);

  const projectId = projection?.thread.projectId;
  const workspaceRoot = useCockpitStore((state) =>
    projectId === undefined ? null : (state.shell.projectsById[projectId]?.workspaceRoot ?? null),
  );
  const projectRoot = projection?.thread.worktreePath ?? workspaceRoot;

  // Selecting inside the store keeps other threads' telemetry and shell ticks from rendering Council.
  const allAgents = useCockpitStore((state) =>
    selectFleetAgentsForThread({
      threadId,
      telemetryByKey: state.subagentTelemetryByKey,
      summaries: subagentsCache?.entries ?? EMPTY_SUMMARIES,
      projection,
    }),
  );
  const childShells = useCockpitStore(
    useShallow((state) =>
      allAgents.map(({ childThreadId }) =>
        childThreadId === null ? null : (state.shell.threadsById[childThreadId] ?? null),
      ),
    ),
  );

  const { candidateEntries, unresolvedSeatKeys } = useMemo<{
    readonly candidateEntries: ReadonlyArray<FleetAgentEntry>;
    readonly unresolvedSeatKeys: ReadonlyArray<string>;
  }>(() => {
    const byKey = new Map(allAgents.map((agent) => [agent.key, agent]));
    const bySubagentId = new Map(allAgents.map((agent) => [agent.subagentId, agent]));
    if (compareSeatKeys.length > 0) {
      const resolved: FleetAgentEntry[] = [];
      const unresolved: string[] = [];
      const seenSubagentIds = new Set<string>();
      for (const key of compareSeatKeys) {
        const task =
          comparison && Object.hasOwn(comparison.tasks, key) ? comparison.tasks[key] : undefined;
        const entry =
          task !== undefined ? bySubagentId.get(task) : (byKey.get(key) ?? bySubagentId.get(key));
        if (entry === undefined) {
          unresolved.push(task ?? key);
        } else if (!seenSubagentIds.has(entry.subagentId)) {
          seenSubagentIds.add(entry.subagentId);
          resolved.push(entry);
        }
      }
      return {
        candidateEntries: resolved,
        unresolvedSeatKeys: unresolved,
      };
    }
    const candidateKeys = resolveCompareCandidateKeys(allAgents, pinnedKeys);
    return {
      candidateEntries: candidateKeys
        .map((key) => byKey.get(key))
        .filter((entry): entry is FleetAgentEntry => entry !== undefined),
      unresolvedSeatKeys: EMPTY_STRINGS,
    };
  }, [allAgents, compareSeatKeys, pinnedKeys, comparison]);

  // Keep scope key unset while explicitly requested keys are still hydrating from snapshot/pages.
  const isHydratingScope =
    unresolvedSeatKeys.length > 0 && (projection === null || subagentsCache?.loading === true);
  const scopeResolution = useMemo(
    () =>
      resolveCouncilScopeKey({
        threadId,
        candidateEntries,
        allAgents,
        unresolvedSeatKeys,
        isHydrating: isHydratingScope,
        originalWaveId: comparison?.waveId,
      }),
    [
      allAgents,
      candidateEntries,
      isHydratingScope,
      threadId,
      unresolvedSeatKeys,
      comparison?.waveId,
    ],
  );
  const scopeKey = scopeResolution?.key ?? null;

  const compareScope = useMemo(
    () => describeCompareScope(allAgents, candidateEntries, pinnedKeys, t),
    [allAgents, candidateEntries, pinnedKeys, t],
  );

  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(scopeKey),
    () => null,
  );

  const viewMode: CouncilViewMode = scopeMemory?.viewMode ?? defaultViewMode;
  const isAnalyticalView = viewMode !== "columns";

  const chronologicalWaves = useMemo(
    () => groupFleetAgentsByWave(allAgents, "all").toReversed(),
    [allAgents],
  );
  const activeWaveId = scopeResolution?.kind === "wave" ? scopeResolution.waveId : null;
  const activeRoundIndex =
    activeWaveId === null
      ? -1
      : chronologicalWaves.findIndex((wave) => wave.waveId === activeWaveId);
  const currentRoundNumber = activeRoundIndex >= 0 ? activeRoundIndex + 1 : null;
  const previousRoundWave =
    activeRoundIndex > 0 ? (chronologicalWaves[activeRoundIndex - 1] ?? null) : null;
  const previousRoundNumber = previousRoundWave !== null ? activeRoundIndex : null;

  const isHalfTileViewport = useIsHalfTileViewport();
  const viewportWidth = useViewportWidth();
  const measuredSectionSize = useElementSize(sectionRef, {
    measurement: "rect",
    observeWindowResize: true,
  });
  const containerWidth = measuredSectionSize.width > 0 ? measuredSectionSize.width : viewportWidth;

  // A layout effect registers before the passive effects of panels nested in Compare, which stay above it.
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds Compare's place in the App Escape layer stack while it is mounted
  useLayoutEffect(
    () =>
      pushEscapeLayer(() => {
        const state = useCockpitStore.getState();
        if (
          hasBlockingModal(state) ||
          state.navOverlayOpen ||
          isEditableElement(globalThis.document?.activeElement ?? null)
        ) {
          return false;
        }
        if (!cancelActiveVoiceCapture()) setCompareOpen(false);
        return true;
      }),
    [setCompareOpen],
  );

  const maxColumns = resolveMaxColumnsForWidth(containerWidth);
  // A displacement only describes the seat set and column capacity it happened in.
  const columnNotice =
    storedColumnNotice?.scopeKey === scopeKey && storedColumnNotice.maxColumns === maxColumns
      ? storedColumnNotice
      : null;

  const { effectiveOpenKeys, hasRetainedOpenColumns } = useMemo<{
    readonly effectiveOpenKeys: ReadonlyArray<string>;
    readonly hasRetainedOpenColumns: boolean;
  }>(() => {
    const bySubagentId = new Map(candidateEntries.map((entry) => [entry.subagentId, entry.key]));
    const byKey = new Map(candidateEntries.map((entry) => [entry.key, entry.key]));
    const savedIds = scopeMemory?.openColumnSeatIds ?? [];
    const retained: string[] = [];
    for (const id of savedIds) {
      const resolvedKey = bySubagentId.get(id) ?? byKey.get(id);
      if (resolvedKey !== undefined && !retained.includes(resolvedKey)) {
        retained.push(resolvedKey);
      }
    }
    if (retained.length > 0) {
      return {
        effectiveOpenKeys: retained.slice(-maxColumns),
        hasRetainedOpenColumns: true,
      };
    }
    return {
      effectiveOpenKeys: selectDefaultOpenEntries(candidateEntries, containerWidth).map(
        (entry) => entry.key,
      ),
      hasRetainedOpenColumns: false,
    };
  }, [candidateEntries, containerWidth, maxColumns, scopeMemory?.openColumnSeatIds]);

  const openKeySet = useMemo(() => new Set(effectiveOpenKeys), [effectiveOpenKeys]);

  const {
    seats,
    previousRoundSeats,
    openSeats,
    hydratedSeats,
    hydrationOutcomes,
    failedReportCount,
    isSeatHydrationPending,
    retryFailedReports,
  } = useCouncilReportHydration({
    threadId,
    connectionState,
    getTurnItem,
    allAgents,
    childShells,
    candidateEntries,
    previousRoundAgents: previousRoundWave?.agents ?? EMPTY_AGENTS,
    effectiveOpenKeys,
    isAnalyticalView,
    focusedSubagentId: scopeMemory?.passage?.seatId ?? null,
    fleetT,
    retryHydrationJumpRef,
  });

  const seatVersionsByKey = useMemo<ReadonlyMap<string, SeatResultVersion>>(
    () => new Map(seats.map((seat) => [seat.entry.key, seat.version])),
    [seats],
  );

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- seeds initial Raw Columns task IDs into scope memory once ready so late projected verdicts cannot evict columns being read
  useEffect(() => {
    if (
      viewMode !== "columns" ||
      scopeKey === null ||
      isHydratingScope ||
      candidateEntries.length === 0 ||
      hasRetainedOpenColumns
    ) {
      return;
    }
    const rectWidth = sectionRef.current?.getBoundingClientRect().width ?? 0;
    const measuredWidth = rectWidth > 0 ? rectWidth : containerWidth;
    const initialSeatIds = selectDefaultOpenEntries(candidateEntries, measuredWidth).map(
      (entry) => entry.subagentId,
    );
    if (initialSeatIds.length > 0) {
      patchCouncilScopeMemory(scopeKey, { openColumnSeatIds: initialSeatIds });
    }
  }, [
    candidateEntries,
    containerWidth,
    hasRetainedOpenColumns,
    isHydratingScope,
    scopeKey,
    viewMode,
  ]);

  const freezeOpenColumnsPatch = useCallback(
    () =>
      !hasRetainedOpenColumns && openSeats.length > 0
        ? { openColumnSeatIds: openSeats.map((seat) => seat.entry.subagentId) }
        : {},
    [hasRetainedOpenColumns, openSeats],
  );

  const {
    registerColumnScrollNode,
    handleColumnScroll,
    queueColumnJump,
    cancelQueuedJump,
    scrollSeatColumnToHeading,
    recordColumnScrollTop,
    getColumnScrollTop,
  } = useCouncilColumnScroll({
    scopeKey,
    viewMode,
    openSeats,
    hydrationOutcomes,
    isSeatHydrationPending,
    hasRetainedOpenColumns,
    freezeOpenColumnsPatch,
    retryHydrationJumpRef,
  });

  const workingSetCollisions = useMemo(() => {
    const visibleAgents = (isAnalyticalView ? seats : openSeats).map((seat) => seat.entry);
    const collisionsByAgent = detectWorkingSetCollisions(visibleAgents, {
      includeCompleted: true,
    });
    if (collisionsByAgent.size === 0) return [];
    const titlesByPath = new Map<string, string[]>();
    for (const agent of visibleAgents) {
      const agentCollisions = collisionsByAgent.get(agent.key);
      if (!agentCollisions) continue;
      for (const collision of agentCollisions) {
        const existing = titlesByPath.get(collision.path);
        if (existing === undefined) {
          titlesByPath.set(collision.path, [agent.title]);
        } else {
          existing.push(agent.title);
        }
      }
    }
    return [...titlesByPath.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([path, seatTitles]) => ({ path, seatTitles }));
  }, [isAnalyticalView, openSeats, seats]);

  const recordRawPassage = useCallback(
    (seat: ResolvedCouncilSeat, heading?: MarkdownHeadingAnchor) => {
      const passage: SavedCouncilPassage = {
        seatId: seat.entry.subagentId,
        seatIndex: seat.seatIndex,
        seatTitle: seat.entry.title,
        metaFp: seat.version.metaFp,
        contentHash: seat.version.contentHash,
        hadReport: hasReadableEvidence(seat),
        ...(heading ? { headingId: heading.id, headingKey: heading.normalizedKey } : {}),
      };
      patchCouncilScopeMemory(scopeKey, { passage });
    },
    [scopeKey],
  );

  const commitOpenColumns = useCallback(
    (nextKeys: ReadonlyArray<string>, notice: ColumnLimitNotice | null) => {
      const seatByKey = new Map(seats.map((seat) => [seat.entry.key, seat.entry.subagentId]));
      const seatIds = nextKeys.map((key) => seatByKey.get(key) ?? key);
      patchCouncilScopeMemory(scopeKey, { openColumnSeatIds: seatIds });
      setColumnNotice(notice);
    },
    [scopeKey, seats],
  );

  /** Adds one column, displacing the oldest when the pane is full. */
  const openColumn = useCallback(
    (seatKey: string) => {
      if (effectiveOpenKeys.includes(seatKey)) return;
      if (maxColumns === 1 || effectiveOpenKeys.length < maxColumns) {
        commitOpenColumns(maxColumns === 1 ? [seatKey] : [...effectiveOpenKeys, seatKey], null);
        return;
      }
      const displaced = seats.find((seat) => seat.entry.key === effectiveOpenKeys[0]);
      commitOpenColumns([...effectiveOpenKeys.slice(1), seatKey], {
        scopeKey,
        maxColumns,
        totalSeats: seats.length,
        displacedTitle: displaced?.entry.title ?? null,
      });
    },
    [commitOpenColumns, effectiveOpenKeys, maxColumns, scopeKey, seats],
  );

  const handleToggleSeat = (seatKey: string) => {
    if (maxColumns === 1) {
      commitOpenColumns([seatKey], null);
    } else if (!effectiveOpenKeys.includes(seatKey)) {
      openColumn(seatKey);
    } else if (effectiveOpenKeys.length > 1) {
      const closing = seats.find((seat) => seat.entry.key === seatKey);
      if (closing) cancelQueuedJump(closing.entry.subagentId);
      commitOpenColumns(
        effectiveOpenKeys.filter((key) => key !== seatKey),
        null,
      );
    }
  };

  const activeSyncHeadingKey = scopeMemory?.activeSyncHeadingKey ?? null;
  const focusedHeadingBySeatId = scopeMemory?.focusedHeadingBySeatId ?? {};

  const handleSyncAllToSection = useCallback(
    (targetKey: string) => {
      cancelQueuedJump();
      for (const seat of openSeats) {
        const matchedKey = findMatchingHeadingKey(seat.headings, targetKey) ?? targetKey;
        if (scrollSeatColumnToHeading(seat.entry.key, matchedKey)) {
          const scrollTop = getColumnScrollTop(seat.entry.key);
          if (scrollTop !== null) {
            recordColumnScrollTop(seat.entry.subagentId, scrollTop);
          }
        }
      }
      patchCouncilScopeMemory(scopeKey, {
        ...freezeOpenColumnsPatch(),
        activeSyncHeadingKey: targetKey,
      });
    },
    [
      cancelQueuedJump,
      freezeOpenColumnsPatch,
      getColumnScrollTop,
      openSeats,
      recordColumnScrollTop,
      scopeKey,
      scrollSeatColumnToHeading,
    ],
  );

  const toMatrixInput = useCallback(
    (seat: ResolvedCouncilSeat): CouncilMatrixInput => ({
      agent: seat.entry,
      reportMarkdown: seat.markdown,
      structuredResult: seat.structuredResult,
      hasFullReport: seat.hasFullReport,
      // Raw Columns fetch only the open seats, so an unopened one is not loading.
      isLoading:
        !seat.hasFullReport &&
        seat.fetchKey !== null &&
        hydrationOutcomes[seat.fetchKey] === undefined &&
        hydratedSeats.includes(seat),
      needsOperatorAttention: seat.status.needsOperatorAttention,
      statusCode: seat.status.code,
    }),
    [hydratedSeats, hydrationOutcomes],
  );
  const matrixSeats = useMemo(() => seats.map(toMatrixInput), [seats, toMatrixInput]);
  const [buildCurrentMatrix] = useState(createCouncilMatrixBuilder);
  const [buildPreviousMatrix] = useState(createCouncilMatrixBuilder);
  const currentMatrix = useMemo(
    () => buildCurrentMatrix(matrixSeats, { unresolvedSeatCount: unresolvedSeatKeys.length }),
    [buildCurrentMatrix, matrixSeats, unresolvedSeatKeys.length],
  );
  const previousRoundMatrix = useMemo(
    () =>
      previousRoundSeats.length === 0
        ? null
        : buildPreviousMatrix(previousRoundSeats.map(toMatrixInput)),
    [buildPreviousMatrix, previousRoundSeats, toMatrixInput],
  );
  const roundDelta = useMemo(
    () => computeCouncilRoundDelta(previousRoundMatrix, currentMatrix),
    [currentMatrix, previousRoundMatrix],
  );

  const handleColumnOutlineClick = (seat: ResolvedCouncilSeat, heading: MarkdownHeadingAnchor) => {
    const matchedTopicKey = resolveTopicKeyForColumnHeading(
      currentMatrix,
      seat.entry.key,
      heading.normalizedKey,
    );
    patchCouncilScopeMemory(scopeKey, {
      ...freezeOpenColumnsPatch(),
      seatKey: seat.entry.key,
      ...(matchedTopicKey !== null ? { topicKey: matchedTopicKey } : {}),
      focusedHeadingBySeatId: {
        ...focusedHeadingBySeatId,
        [seat.entry.subagentId]: { id: heading.id, normalizedKey: heading.normalizedKey },
      },
    });
    if (matchedTopicKey !== null) {
      setCouncilTopicKeyForThread(threadId, matchedTopicKey);
    }
    recordRawPassage(seat, heading);
    if (scrollSeatColumnToHeading(seat.entry.key, heading.normalizedKey, heading.id)) {
      cancelQueuedJump(seat.entry.subagentId);
      const scrollTop = getColumnScrollTop(seat.entry.key);
      if (scrollTop !== null) {
        recordColumnScrollTop(seat.entry.subagentId, scrollTop);
      }
    } else {
      queueColumnJump({
        seatId: seat.entry.subagentId,
        kind: "heading",
        targetKey: heading.normalizedKey,
        targetHeadingId: heading.id,
      });
    }
  };

  const handleJumpToRawBlocker = (seatKey: string) => {
    const target = seats.find((seat) => seat.entry.key === seatKey);
    if (!target) return;
    if (!openKeySet.has(seatKey)) {
      openColumn(seatKey);
    } else if (!hasRetainedOpenColumns) {
      commitOpenColumns(effectiveOpenKeys, columnNotice);
    }
    const blockerTarget =
      selectCouncilBlockerTargets(currentMatrix).find((item) => item.seatKey === seatKey) ?? null;
    const matchedTopicKey =
      blockerTarget?.topicKey ??
      resolveTopicKeyForColumnHeading(currentMatrix, seatKey, "blockers");
    patchCouncilScopeMemory(scopeKey, {
      seatKey: target.entry.key,
      ...(matchedTopicKey !== null ? { topicKey: matchedTopicKey } : {}),
    });
    if (matchedTopicKey !== null) {
      setCouncilTopicKeyForThread(threadId, matchedTopicKey);
    }
    recordRawPassage(target);
    queueColumnJump({
      seatId: target.entry.subagentId,
      kind: "blocker",
      targetKey: "blockers",
    });
  };

  const handleDismissRawNotices = () => {
    const savedPassage = scopeMemory?.passage ?? null;
    if (!savedPassage) return;
    const seat = seats.find((candidate) => candidate.entry.subagentId === savedPassage.seatId);
    if (seat) {
      recordRawPassage(seat);
    } else {
      patchCouncilScopeMemory(scopeKey, { passage: null });
    }
  };

  const handleInspectSeat = (entry: FleetAgentEntry) => {
    const seat = seats.find((candidate) => candidate.entry.subagentId === entry.subagentId);
    if (seat) {
      recordRawPassage(seat);
    }
    inspectSubagent({
      key: entry.key,
      owningThreadId: entry.owningThreadId,
      subagentId: entry.subagentId,
      childThreadId: entry.childThreadId,
      origin: entry.origin,
    });
    setCompareOpen(false);
  };

  const handleCopyDigest = () => {
    const digest = buildCouncilCompareDigest(seats, unresolvedSeatKeys);
    if (!digest) return;
    copy(digest);
  };

  const waveRoundByWaveId = useMemo(() => {
    const map = new Map<string, number>();
    chronologicalWaves.forEach((wave, index) => {
      map.set(wave.waveId, index + 1);
    });
    return map;
  }, [chronologicalWaves]);

  const isMixedWave = compareScope?.kind === "mixed";

  const followUpWave = useMemo(() => {
    if (activeWaveId === null || chronologicalWaves.length < 2) return null;
    const latestWave = chronologicalWaves[chronologicalWaves.length - 1];
    if (!latestWave || latestWave.waveId === activeWaveId || latestWave.agents.length >= 2) {
      return null;
    }
    return {
      waveId: latestWave.waveId,
      roundNumber: chronologicalWaves.length,
      seatCount: latestWave.agents.length,
    };
  }, [activeWaveId, chronologicalWaves]);

  const councilRoundTabs = useMemo<ReadonlyArray<CouncilRoundTabItem>>(
    () =>
      chronologicalWaves.length < 2
        ? []
        : chronologicalWaves.map((wave, index) => ({
            waveId: wave.waveId,
            roundNumber: index + 1,
            label: formatWaveLabel(wave),
            seatCount: wave.agents.length,
            active: wave.waveId === activeWaveId,
          })),
    [activeWaveId, chronologicalWaves],
  );

  const resolveHeadingTargetForTopic = useCallback(
    (topicKey: string | null, seatKey: string | null): string | null => {
      if (topicKey === null || topicKey === "bucket:summary") return null;
      const row = currentMatrix.rows.find((candidate) => candidate.topicKey === topicKey);
      if (row && seatKey !== null) {
        const cellHeadingKey = row.cellsBySeatKey[seatKey]?.sourceHeadingKey ?? null;
        if (cellHeadingKey !== null && cellHeadingKey.length > 0) {
          return cellHeadingKey;
        }
      }
      if (topicKey === "bucket:blockers") return "blockers";
      if (topicKey === "bucket:majors") return "majors";
      if (topicKey === "bucket:minor-risks") return "minors";
      if (row) return row.topicLabel;
      return topicKey.replace(/^(?:file:|topic:)/u, "");
    },
    [currentMatrix.rows],
  );

  const openColumnsForTopicJump = useCallback(
    (targetSeatKey: string | null, topicKey: string | null, recordFocus: boolean) => {
      const target =
        (targetSeatKey === null
          ? undefined
          : seats.find((candidate) => candidate.entry.key === targetSeatKey)) ??
        openSeats[0] ??
        seats[0];
      const headingTarget = resolveHeadingTargetForTopic(
        topicKey,
        target?.entry.key ?? targetSeatKey,
      );
      if (target) {
        openColumn(target.entry.key);
        if (recordFocus) {
          recordRawPassage(target);
        }
      }
      patchCouncilScopeMemory(scopeKey, {
        viewMode: "columns",
        ...(topicKey !== null ? { topicKey } : {}),
        ...(target ? { seatKey: target.entry.key } : {}),
      });
      if (target && headingTarget !== null) {
        queueColumnJump({
          seatId: target.entry.subagentId,
          kind: "heading",
          targetKey: headingTarget,
        });
      }
    },
    [
      openColumn,
      openSeats,
      queueColumnJump,
      recordRawPassage,
      resolveHeadingTargetForTopic,
      scopeKey,
      seats,
    ],
  );

  const handleSetViewMode = useCallback(
    (nextMode: CouncilViewMode) => {
      if (nextMode === "columns" && viewMode !== "columns") {
        const memory = readCouncilScopeMemory(scopeKey);
        const savedTopic = memory?.topicKey ?? null;
        const savedSeat = memory?.seatKey ?? null;
        if (savedTopic !== null || savedSeat !== null) {
          openColumnsForTopicJump(savedSeat, savedTopic, false);
          return;
        }
      }
      patchCouncilScopeMemory(scopeKey, { viewMode: nextMode });
      if (nextMode !== "columns") cancelQueuedJump();
    },
    [cancelQueuedJump, openColumnsForTopicJump, scopeKey, viewMode],
  );

  const handleOpenRawReport = useCallback(
    (seat: CouncilMatrixSeat, topicKey: string) => {
      openColumnsForTopicJump(seat.key, topicKey, true);
    },
    [openColumnsForTopicJump],
  );

  const handleCompareTopicInRaw = useCallback(
    (topicKey: string, seatKeys: ReadonlyArray<string>) => {
      const validKeys = seatKeys
        .filter((key) => seats.some((candidate) => candidate.entry.key === key))
        .slice(0, maxColumns);
      if (validKeys.length === 0) return;
      commitOpenColumns(validKeys, null);
      const primaryKey = validKeys[0]!;
      const primarySeat = seats.find((candidate) => candidate.entry.key === primaryKey);
      const headingTarget = resolveHeadingTargetForTopic(topicKey, primaryKey);
      if (primarySeat) {
        recordRawPassage(primarySeat);
      }
      patchCouncilScopeMemory(scopeKey, {
        viewMode: "columns",
        topicKey,
        seatKey: primaryKey,
      });
      if (primarySeat && headingTarget !== null) {
        queueColumnJump({
          seatId: primarySeat.entry.subagentId,
          kind: "heading",
          targetKey: headingTarget,
        });
      }
    },
    [
      commitOpenColumns,
      maxColumns,
      queueColumnJump,
      recordRawPassage,
      resolveHeadingTargetForTopic,
      scopeKey,
      seats,
    ],
  );

  /** Compares other seats while keeping the view the operator is in. */
  const compareAgents = useCallback(
    (agents: ReadonlyArray<FleetAgentEntry>, originalWaveId?: string) => {
      if (agents.length === 0) return;
      const targetScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: agents,
        allAgents,
        originalWaveId,
      });
      if (targetScope && readCouncilScopeMemory(targetScope.key)?.viewMode === undefined) {
        patchCouncilScopeMemory(targetScope.key, { viewMode });
      }
      openCompareWithKeys(
        threadId,
        agents.map((agent) => agent.key),
      );
    },
    [allAgents, openCompareWithKeys, threadId, viewMode],
  );

  const handleSelectAllWaves = useCallback(
    () => compareAgents(allAgents),
    [allAgents, compareAgents],
  );

  const handleMergeFollowUpWave = useCallback(
    (waveId: string) => {
      const extra = chronologicalWaves.find((wave) => wave.waveId === waveId)?.agents;
      if (extra) compareAgents([...new Set([...candidateEntries, ...extra])]);
    },
    [candidateEntries, chronologicalWaves, compareAgents],
  );

  const handleSelectRound = useCallback(
    (waveId: string) => {
      const wave = chronologicalWaves.find((candidate) => candidate.waveId === waveId);
      if (!wave || wave.agents.length === 0) return;
      setSelectedWaveIdForThread(threadId, waveId);
      compareAgents(wave.agents, waveId);
    },
    [chronologicalWaves, compareAgents, setSelectedWaveIdForThread, threadId],
  );

  const handleSelectResolvedTopic = useCallback(
    (topicKey: string) => {
      if (previousRoundWave === null) return;
      const prevScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: previousRoundWave.agents,
        allAgents,
        originalWaveId: previousRoundWave.waveId,
      });
      if (prevScope) {
        patchCouncilScopeMemory(prevScope.key, { topicKey, viewMode });
      }
      handleSelectRound(previousRoundWave.waveId);
    },
    [allAgents, handleSelectRound, previousRoundWave, threadId, viewMode],
  );

  const shouldShowNavToggle = showNavToggle ?? (onOpenNav !== undefined || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));
  const visibleCount = openSeats.length;
  const roundSeatCount = seats.length + unresolvedSeatKeys.length;
  const roundSeatLabel =
    roundSeatCount === 1
      ? t("{count} seat", { count: roundSeatCount })
      : t("{count} seats", { count: roundSeatCount });

  const viewModeLabels: Readonly<Record<CouncilViewMode, string>> = {
    observatory: t("Observatory"),
    matrix: t("Matrix"),
    columns: t("Raw Columns"),
  };

  return (
    <section
      ref={sectionRef}
      aria-label={t("Council Compare")}
      data-compare-max-columns={String(maxColumns)}
      data-council-scope-key={scopeKey ?? undefined}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-rail)]"
    >
      <header className="shrink-0 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)]">
        <div
          className={`flex min-h-[var(--topbar-height)] flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3.5 py-1 ${
            isAnalyticalView ? "" : "border-b border-[var(--hairline-subtle)]/60"
          }`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {shouldShowNavToggle ? (
              <button
                type="button"
                aria-label={t("Open navigation rail ({keys})", { keys: SHORTCUT.search })}
                onClick={handleOpenNav}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                {isSidebarCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" />
                ) : (
                  <PanelLeft className="h-4 w-4" />
                )}
              </button>
            ) : null}
            <Columns2 className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
            <h2 className="shrink-0 text-sm font-medium text-[var(--ink-primary)]">
              {t("Council Compare")}
            </h2>
            {compareScope !== null ? (
              <span
                data-compare-scope={compareScope.kind}
                className="shrink-0 rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] px-1.5 font-mono text-2xs text-[var(--ink-secondary)]"
              >
                {compareScope.label}
                {unresolvedSeatKeys.length > 0
                  ? t(" · {count} missing", { count: unresolvedSeatKeys.length })
                  : ""}
              </span>
            ) : null}
            {isAnalyticalView && seats.length > 0 ? (
              <CouncilHeroHeader inline={true} roundSummary={currentMatrix.roundSummary} />
            ) : null}
            {isAnalyticalView ? null : (
              <span className="tabular-nums truncate font-mono text-2xs text-[var(--ink-muted)]">
                {hasSplitVerdicts(seats) ? (
                  <span className="text-[var(--status-needs-you)]">{t("Split verdicts")} · </span>
                ) : null}
                {t("Showing {visible} of {total}", { visible: visibleCount, total: seats.length })}
                {seats.length > maxColumns ? t(" · max {max}", { max: maxColumns }) : ""}
              </span>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <div
              role="group"
              aria-label={t("Council view mode")}
              className="mr-1 inline-flex items-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-0.5"
            >
              {VIEW_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={viewMode === mode}
                  onClick={() => handleSetViewMode(mode)}
                  className={`h-6 cursor-pointer rounded-[var(--radius-chip)] px-2 font-mono text-2xs font-medium ${
                    viewMode === mode
                      ? "bg-[var(--syn-cyan-surface)] text-[var(--syn-cyan)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {viewModeLabels[mode]}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={roundSeatCount === 0}
              onClick={handleCopyDigest}
              title={t("Copy digest")}
              aria-label={
                roundSeatCount === 1
                  ? t("Copy digest for all {count} seat in this round", { count: roundSeatCount })
                  : t("Copy digest for all {count} seats in this round", { count: roundSeatCount })
              }
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              {copiedDigest ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span className={containerWidth < 670 ? "sr-only" : undefined}>
                {copiedDigest ? t("Copied") : t("Copy Digest ({seats})", { seats: roundSeatLabel })}
              </span>
            </button>

            <button
              type="button"
              aria-label={t("Close Council Compare (Esc)")}
              onClick={() => setCompareOpen(false)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {failedReportCount > 0 ? (
          <div
            role="status"
            data-council-hydration-failed={String(failedReportCount)}
            className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline-subtle)]/60 bg-[var(--status-needs-you-surface)] px-3.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
          >
            <span className="min-w-0">
              {failedReportCount === 1
                ? t("1 report could not be loaded. Its findings are not counted.")
                : t("{count} reports could not be loaded. Their findings are not counted.", {
                    count: failedReportCount,
                  })}
            </span>
            <button
              type="button"
              data-council-retry-reports="true"
              onClick={retryFailedReports}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/50 px-2 font-mono font-medium hover:bg-[var(--surface-hover)]"
            >
              <RotateCw className="h-3 w-3" aria-hidden="true" />
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {isAnalyticalView ? null : (
          <CouncilRawColumnsHeader
            seats={seats}
            openSeats={openSeats}
            openKeySet={openKeySet}
            roundSummary={currentMatrix.roundSummary}
            savedPassage={scopeMemory?.passage ?? null}
            councilRoundTabs={councilRoundTabs}
            roundDelta={roundDelta}
            previousRoundNumber={previousRoundNumber}
            columnNotice={columnNotice}
            activeSyncHeadingKey={activeSyncHeadingKey}
            workingSetCollisions={workingSetCollisions}
            onJumpToRawBlocker={handleJumpToRawBlocker}
            onSelectRound={handleSelectRound}
            onSelectResolvedTopic={handleSelectResolvedTopic}
            onDismissRawNotices={handleDismissRawNotices}
            onToggleSeat={handleToggleSeat}
            onDismissColumnNotice={() => setColumnNotice(null)}
            onSyncAllToSection={handleSyncAllToSection}
          />
        )}
      </header>

      {isAnalyticalView && seats.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <PanelErrorBoundary panelName={t("Council Verdict Matrix")} inline={true}>
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--ink-muted)]">
                  {t("Loading Verdict Matrix...")}
                </div>
              }
            >
              <CouncilVerdictMatrix
                threadId={threadId}
                seats={matrixSeats}
                viewMode={viewMode}
                matrix={currentMatrix}
                scopeKey={scopeKey}
                seatVersionsByKey={seatVersionsByKey}
                rounds={councilRoundTabs}
                waveRoundByWaveId={waveRoundByWaveId}
                isMixedWave={isMixedWave}
                allWavesSeatCount={allAgents.length}
                followUpWave={followUpWave}
                roundDelta={roundDelta}
                currentRoundNumber={currentRoundNumber}
                previousRoundNumber={previousRoundNumber}
                workingSetCollisions={workingSetCollisions}
                onSelectRound={handleSelectRound}
                onSelectAllWaves={handleSelectAllWaves}
                onMergeFollowUpWave={handleMergeFollowUpWave}
                onSelectResolvedTopic={handleSelectResolvedTopic}
                onInspectSeat={handleInspectSeat}
                onOpenRawReport={handleOpenRawReport}
                onCompareTopicInRaw={handleCompareTopicInRaw}
              />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      ) : (
        <CouncilRawColumns
          openSeats={openSeats}
          pinnedSet={pinnedSet}
          focusedHeadingBySeatId={focusedHeadingBySeatId}
          projectRoot={projectRoot}
          onOpenImage={onOpenImage}
          onInspectSeat={handleInspectSeat}
          onTogglePin={(seatKey) => togglePinForCompare(threadId, seatKey)}
          onToggleSeat={handleToggleSeat}
          onColumnOutlineClick={handleColumnOutlineClick}
          onSyncAllToSection={handleSyncAllToSection}
          registerColumnScrollNode={registerColumnScrollNode}
          onColumnScroll={handleColumnScroll}
        />
      )}
    </section>
  );
}

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { useT, type Translator } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  resolveDefaultCouncilFocus,
  selectCappedCouncilSeatKeys,
  selectCouncilBlockerTargets,
  type CouncilBlockerTarget,
  type CouncilCellSeverity,
  type CouncilCellStance,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
} from "../../state/councilMatrix.ts";
import {
  getCouncilCacheGeneration,
  isSeatResultSuperseded,
  patchCouncilScopeMemory,
  readCouncilScopeMemory,
  subscribeCouncilScopeMemory,
  type CouncilReportChangeNotice,
  type CouncilSignalFilter,
  type SavedCouncilPassage,
  type SeatResultVersion,
} from "../../state/councilSessionCache.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import {
  DeltaBadge,
  RawColumnsButton,
  TopicEvidence,
  bestSeatForRow,
  formatCouncilSeatShortBadge,
  formatLoneSeverity,
  formatProvenance,
  partitionRowsBySignal,
  shortSeatTitle,
  type CouncilCoordinate,
  type CouncilViewContext,
} from "./CouncilEvidence.tsx";
import {
  CouncilChangeNotices,
  CouncilDeltaPills,
  CouncilOverlaps,
  CouncilOverviewBar,
  CouncilResolvedTopics,
  CouncilRoundPills,
  NextBlockerButton,
  type CouncilOverviewMarkSeat,
  type CouncilRoundTabItem,
  type CouncilWorkingSetCollision,
} from "./CouncilHandoffParts.tsx";
import { CouncilObservatory, CoverageBar } from "./CouncilObservatory.tsx";
import type { CouncilVisualStateKind } from "./SeatExceptionGlyph.tsx";

export interface CouncilFollowUpWaveOption {
  readonly waveId: string;
  readonly roundNumber: number;
  readonly seatCount: number;
}

export interface CouncilVerdictMatrixProps extends Pick<
  CouncilViewContext,
  | "matrix"
  | "roundDelta"
  | "currentRoundNumber"
  | "previousRoundNumber"
  | "onInspectSeat"
  | "onOpenRawReport"
  | "onCompareTopicInRaw"
> {
  readonly threadId: string;
  readonly seats: ReadonlyArray<CouncilMatrixInput>;
  readonly viewMode: "observatory" | "matrix";
  readonly scopeKey: string | null;
  readonly seatVersionsByKey: ReadonlyMap<string, SeatResultVersion>;
  readonly rounds: ReadonlyArray<CouncilRoundTabItem>;
  readonly waveRoundByWaveId: ReadonlyMap<string, number>;
  readonly isMixedWave: boolean;
  readonly allWavesSeatCount: number;
  readonly followUpWave: CouncilFollowUpWaveOption | null;
  readonly workingSetCollisions: ReadonlyArray<CouncilWorkingSetCollision>;
  readonly onSelectRound: (waveId: string) => void;
  readonly onSelectAllWaves: () => void;
  readonly onMergeFollowUpWave: (waveId: string) => void;
  readonly onSelectResolvedTopic: (topicKey: string) => void;
}

const SEAT_STRIP_CAP = 16;

function visualStateOfSeat(seat: CouncilMatrixSeat): CouncilVisualStateKind {
  if (seat.exceptionKind === "approval") return "approval";
  if (seat.exceptionKind === "failed") return "failed";
  if (seat.exceptionKind === "blocking") return "blocking";
  return seat.reportState === "ready" ? "completed" : "pending";
}

const CELL_GLYPHS: Readonly<
  Record<
    CouncilCellSeverity,
    { readonly path: string; readonly width: number; readonly fill?: number }
  >
> = {
  blocker: { path: "M2.5 9.8L7 4.2L11.5 9.8", width: 2 },
  major: { path: "M7 1.8L12.2 7L7 12.2L1.8 7Z", width: 1.5, fill: 0.22 },
  risk: { path: "M7 1.8L12.2 7L7 12.2L1.8 7Z", width: 1.5, fill: 0.22 },
  minor: { path: "M4.7 7a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0 -4.6 0Z", width: 1, fill: 1 },
  note: { path: "M4.7 7a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0 -4.6 0Z", width: 1, fill: 1 },
  pass: { path: "M2.8 7.4L5.8 10.2L11.4 3.8", width: 1.8 },
  na: { path: "M2.8 7a4.2 4.2 0 1 0 8.4 0a4.2 4.2 0 1 0 -8.4 0Z", width: 1.25 },
};

/** Distinct geometric glyph per severity so silent is never confused with pass. */
function MatrixCellGlyph({ severity }: { readonly severity: CouncilCellSeverity }) {
  const { path, width, fill } = CELL_GLYPHS[severity];
  return (
    <svg
      viewBox="0 0 14 14"
      width={13}
      height={13}
      aria-hidden="true"
      focusable="false"
      data-cell-glyph={severity === "na" ? "silent" : severity}
    >
      <path
        d={path}
        fill={fill === undefined ? "none" : "currentColor"}
        fillOpacity={fill}
        stroke="currentColor"
        strokeWidth={width}
      />
    </svg>
  );
}

const COMPACT_CELL_CODES: Partial<Record<CouncilCellSeverity, string>> = {
  blocker: "B",
  major: "M",
  risk: "R",
};

function compactCellCode(
  severity: CouncilCellSeverity,
  stance: CouncilCellStance,
  compact: boolean,
  t: Translator,
): string | null {
  if (stance === "silent") return null;
  return compact ? (COMPACT_CELL_CODES[severity] ?? null) : formatCouncilSeverityLabel(severity, t);
}

function CompactFindingsMatrix({
  context,
  visibleSeats,
  selectedTopicKey,
  expandedTopicKey,
  signalFilter,
  scrollRef,
  onToggleExpandTopic,
  onShowAllSignals,
}: {
  readonly context: CouncilViewContext;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly selectedTopicKey: string | null;
  readonly expandedTopicKey: string | null;
  readonly signalFilter: CouncilSignalFilter;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly onToggleExpandTopic: (topicKey: string | null) => void;
  readonly onShowAllSignals: () => void;
}) {
  const t = useT("council");
  const { matrix, inputsByKey, badgeBySeatKey, activeSeatKey, onSelectCoordinate } = context;
  const isDenseSeats = visibleSeats.length > 6;
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, visibleSeats.length)),
  } as CSSProperties;
  const { convergingRows, loneHighRows, otherRows } = useMemo(() => {
    const { converging, loneHigh, lowSignal } = partitionRowsBySignal(matrix.rows);
    return {
      convergingRows: converging,
      loneHighRows: loneHigh,
      otherRows: [...lowSignal, ...matrix.rows.filter((row) => row.topicKey === "bucket:summary")],
    };
  }, [matrix.rows]);

  const hasPrioritySignal = convergingRows.length > 0 || loneHighRows.length > 0;
  const showOtherLane = signalFilter === "all" || !hasPrioritySignal;
  const hiddenOtherCount = showOtherLane ? 0 : otherRows.length;

  const renderRow = (row: CouncilMatrixTopicRow) => {
    const isSelectedRow = row.topicKey === selectedTopicKey;
    const isExpanded = row.topicKey === expandedTopicKey;
    const displayTopic = formatCouncilTopicLabel(row.topicKey, row.topicLabel, t);
    const provenanceText = formatProvenance(row, t);
    const escalatorBadge =
      row.uniqueEscalationSeatKey !== null
        ? (badgeBySeatKey.get(row.uniqueEscalationSeatKey) ?? null)
        : null;
    const denominator = Math.max(1, row.activeSeatCount || visibleSeats.length);
    return (
      <div key={row.topicKey} className="syn-council-matrix-group" data-matrix-group={row.topicKey}>
        <div
          className={`syn-council-matrix-row${isDenseSeats ? " syn-council-matrix-row-dense" : ""}`}
          data-matrix-row={row.topicKey}
          data-selected-row={isSelectedRow ? "true" : "false"}
          data-expanded-row={isExpanded ? "true" : "false"}
          data-divergent={row.hasDivergence ? "true" : "false"}
          data-severity={row.highestSeverity}
          data-signal-kind={row.signalKind}
        >
          <button
            type="button"
            className="syn-council-topic syn-council-matrix-sticky"
            aria-pressed={isSelectedRow}
            aria-expanded={isExpanded}
            data-topic-key={row.topicKey}
            data-severity={row.highestSeverity}
            onClick={() => {
              onSelectCoordinate({
                topicKey: row.topicKey,
                seatKey: bestSeatForRow(context, row),
              });
              onToggleExpandTopic(isExpanded ? null : row.topicKey);
            }}
          >
            <span className="syn-council-topic-main">
              <span className="syn-council-topic-title-line">
                <span className="syn-council-topic-label">{displayTopic}</span>
                <DeltaBadge topicKey={row.topicKey} roundDelta={context.roundDelta} />
              </span>
              {provenanceText !== null ? (
                <span className="syn-council-topic-provenance">{provenanceText}</span>
              ) : null}
            </span>
          </button>

          <div
            className="syn-council-signal-cell syn-council-matrix-sticky-signal"
            data-signal-kind={row.signalKind}
          >
            {row.isLoneHighCrit ? (
              <span className="syn-obs-lone-pill" data-severity={row.highestSeverity}>
                {formatLoneSeverity(row.highestSeverity, t)}
              </span>
            ) : (
              <div className="syn-council-signal-stack">
                <span className="syn-council-signal-top">
                  <span className="syn-council-signal-ratio">
                    {row.raisedCount}/{denominator}
                  </span>
                  <CoverageBar row={row} denominator={denominator} />
                </span>
                <span className="syn-council-signal-tags">
                  <span className="syn-council-signal-sev" data-severity={row.highestSeverity}>
                    {formatCouncilSeverityLabel(row.highestSeverity, t)}
                  </span>
                  {row.hasSeveritySplit ? (
                    <span className="syn-obs-meta-tag" data-tag-tone="split">
                      {t("SPLIT")}
                    </span>
                  ) : null}
                  {escalatorBadge !== null ? (
                    <span className="syn-obs-meta-tag" data-tag-tone="escalation">
                      {t("ONLY {seat}", { seat: escalatorBadge })}
                    </span>
                  ) : null}
                </span>
              </div>
            )}
          </div>

          {visibleSeats.map((seat) => {
            const cell = row.cellsBySeatKey[seat.key];
            const severity: CouncilCellSeverity = cell?.severity ?? "na";
            const stance: CouncilCellStance = cell?.stance ?? "silent";
            const isSelectedCell = isSelectedRow && seat.key === activeSeatKey;
            const cellText = cell ? formatCouncilCellLabel(cell, row.topicKey, t) : t("Not raised");
            const cellTitle =
              stance === "silent"
                ? `${seat.title}: ${cellText} (${t("SILENT ≠ PASS")})`
                : `${seat.title}: ${formatCouncilSeverityLabel(severity, t)} · ${cellText}`;
            const codeText = compactCellCode(severity, stance, isDenseSeats, t);
            return (
              <button
                key={seat.key}
                type="button"
                className="syn-council-cell-btn"
                aria-pressed={isSelectedCell}
                aria-label={`${seat.title} · ${displayTopic} · ${
                  stance === "silent" ? t("SILENT ≠ PASS") : formatCouncilSeverityLabel(severity, t)
                }`}
                title={cellTitle}
                data-matrix-cell={`${row.topicKey}::${seat.key}`}
                data-cell-topic-key={row.topicKey}
                data-cell-seat-key={seat.key}
                data-council-focus={JSON.stringify(["cell", seat.subagentId, row.topicKey])}
                data-stance={stance}
                data-severity={severity}
                onClick={() => {
                  onSelectCoordinate({
                    topicKey: row.topicKey,
                    seatKey: seat.key,
                  });
                  onToggleExpandTopic(row.topicKey);
                }}
              >
                <MatrixCellGlyph severity={severity} />
                {codeText !== null ? (
                  <span className="syn-council-cell-code">{codeText}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        {isExpanded ? (
          <div
            className="syn-matrix-inline-tray"
            data-matrix-inline-evidence={row.topicKey}
            role="region"
            aria-label={t("Evidence for {topic}", { topic: displayTopic })}
          >
            <TopicEvidence key={row.topicKey} context={context} row={row} />
            <span className="syn-council-evidence-actions">
              <RawColumnsButton context={context} row={row} />
            </span>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section
      aria-label={t("Compact findings matrix")}
      className="syn-council-panel syn-council-matrix syn-surface"
      data-council-compact-matrix="true"
    >
      <div ref={scrollRef} className="syn-council-matrix-scroll" style={gridStyle}>
        <div
          className={`syn-council-matrix-row syn-council-matrix-head syn-council-mono${
            isDenseSeats ? " syn-council-matrix-row-dense" : ""
          }`}
        >
          <span className="syn-council-matrix-sticky">{t("Finding")}</span>
          <span className="syn-council-matrix-sticky-signal">{t("Signal")}</span>
          {visibleSeats.map((seat) => {
            const badge = badgeBySeatKey.get(seat.key) ?? "S";
            const input = inputsByKey.get(seat.key);
            return (
              <button
                key={seat.key}
                type="button"
                className="syn-council-head-seat"
                title={seat.modelLabel ? `${seat.title} (${seat.modelLabel})` : seat.title}
                style={seatColorStyle(seat.providerColorVar)}
                data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
                data-seat-key={seat.key}
                data-focused-seat={seat.key === activeSeatKey ? "true" : undefined}
                onClick={() => {
                  if (input) context.onInspectSeat(input.agent);
                }}
              >
                <span className="syn-council-dot" aria-hidden="true" />
                <span className="syn-council-head-seat-badge">{badge}</span>
                {isDenseSeats ? null : (
                  <span className="syn-council-head-seat-name">{shortSeatTitle(seat, 14)}</span>
                )}
              </button>
            );
          })}
        </div>

        {matrix.rows.length === 0 ? (
          <p className="syn-council-empty">{t("No findings to align yet.")}</p>
        ) : (
          <>
            {convergingRows.length > 0 ? (
              <>
                <div
                  className="syn-council-lane-divider syn-council-mono"
                  data-matrix-lane="converging"
                >
                  <span>
                    {t("Converging · 2+ seats ({count})", { count: convergingRows.length })}
                  </span>
                </div>
                {convergingRows.map(renderRow)}
              </>
            ) : null}

            {loneHighRows.length > 0 ? (
              <>
                <div
                  className="syn-council-lane-divider syn-council-lane-divider-lone syn-council-mono"
                  data-matrix-lane="lone"
                >
                  <span>
                    {t("Lone high-criticality · 1 seat ≥ major/risk ({count})", {
                      count: loneHighRows.length,
                    })}
                  </span>
                </div>
                {loneHighRows.map(renderRow)}
              </>
            ) : null}

            {showOtherLane && otherRows.length > 0 ? (
              <>
                {hasPrioritySignal ? (
                  <div
                    className="syn-council-lane-divider syn-council-mono"
                    data-matrix-lane="other"
                  >
                    <span>{t("Other findings ({count})", { count: otherRows.length })}</span>
                  </div>
                ) : null}
                {otherRows.map(renderRow)}
              </>
            ) : null}

            {hiddenOtherCount > 0 ? (
              <div className="syn-council-matrix-tail" data-matrix-hidden-tail="true">
                <span className="syn-council-matrix-tail-text">
                  {hiddenOtherCount === 1
                    ? t("1 low-signal single-seat finding hidden")
                    : t("{count} low-signal single-seat findings hidden", {
                        count: hiddenOtherCount,
                      })}
                </span>
                <button type="button" className="syn-council-link-btn" onClick={onShowAllSignals}>
                  {t("Show all")}
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>

      <footer
        className="syn-council-matrix-legend syn-council-mono"
        aria-label={t("Matrix legend")}
      >
        <span>
          {t("▲ Blocker · ◆ Major / Risk · · Note · ✓ Explicit Pass · ○ Silent (SILENT ≠ PASS)")}
        </span>
      </footer>
    </section>
  );
}

function useCouncilScrollRef(
  scopeKey: string | null,
  top: "bodyScrollTop" | "matrixScrollTop" | "evidenceScrollTop",
) {
  return useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return;
      const generation = getCouncilCacheGeneration();
      const saved = readCouncilScopeMemory(scopeKey);
      const matrix = top === "matrixScrollTop";
      el.scrollTop = saved?.[top] ?? 0;
      if (matrix) el.scrollLeft = saved?.matrixScrollLeft ?? 0;

      // The DOM owns transient offsets. Detach also covers view changes before scrollend.
      const flush = () => {
        if (generation !== getCouncilCacheGeneration()) return;
        const current = readCouncilScopeMemory(scopeKey);
        if (
          (current?.[top] ?? 0) === el.scrollTop &&
          (!matrix || (current?.matrixScrollLeft ?? 0) === el.scrollLeft)
        )
          return;
        patchCouncilScopeMemory(scopeKey, {
          [top]: el.scrollTop,
          ...(matrix ? { matrixScrollLeft: el.scrollLeft } : {}),
        });
      };
      el.addEventListener("scrollend", flush);
      return () => {
        el.removeEventListener("scrollend", flush);
        flush();
      };
    },
    [scopeKey, top],
  );
}

export function CouncilVerdictMatrix({
  threadId,
  seats,
  matrix,
  viewMode,
  scopeKey,
  seatVersionsByKey,
  rounds,
  waveRoundByWaveId,
  isMixedWave,
  allWavesSeatCount,
  followUpWave,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  workingSetCollisions,
  onSelectRound,
  onSelectAllWaves,
  onMergeFollowUpWave,
  onSelectResolvedTopic,
  onInspectSeat,
  onOpenRawReport,
  onCompareTopicInRaw,
}: CouncilVerdictMatrixProps) {
  const t = useT("council");
  const blockerTargets = useMemo(() => selectCouncilBlockerTargets(matrix), [matrix]);
  const defaultFocus = useMemo(() => resolveDefaultCouncilFocus(matrix), [matrix]);
  const loneBlockerSet = useMemo(
    () => new Set(matrix.roundSummary.loneBlockerSeatKeys),
    [matrix.roundSummary.loneBlockerSeatKeys],
  );

  const storedTopicKey = useCockpitStore(
    (state) => state.councilTopicKeyByThreadId[threadId] ?? null,
  );
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);

  const [showAllCappedSeats, setShowAllCappedSeats] = useState(false);
  const [observatoryDeskOpen, setObservatoryDeskOpen] = useState(false);
  const [matrixExpandedTopicKey, setMatrixExpandedTopicKey] = useState<string | null>(null);
  const bodyRef = useCouncilScrollRef(scopeKey, "bodyScrollTop");
  const revealSeat = useRef<string | null>(null);
  const matrixScrollElRef = useCouncilScrollRef(scopeKey, "matrixScrollTop");
  const evidenceScrollElRef = useCouncilScrollRef(scopeKey, "evidenceScrollTop");
  const evidenceCardRefs = useRef<Map<string, HTMLElement>>(new Map());

  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(scopeKey),
    () => null,
  );

  const signalFilter: CouncilSignalFilter = scopeMemory?.signalFilter ?? "signal";
  const showSilentSeats = scopeMemory?.showSilentSeats === true;

  const setSignalFilter = useCallback(
    (next: CouncilSignalFilter) => {
      patchCouncilScopeMemory(scopeKey, { signalFilter: next });
    },
    [scopeKey],
  );

  const toggleShowSilentSeats = useCallback(() => {
    patchCouncilScopeMemory(scopeKey, { showSilentSeats: !showSilentSeats });
  }, [scopeKey, showSilentSeats]);

  const passageFor = useCallback(
    (seat: CouncilMatrixSeat): SavedCouncilPassage => {
      const version = seatVersionsByKey.get(seat.key);
      return {
        seatId: seat.subagentId,
        seatIndex: seat.seatIndex,
        seatTitle: seat.title,
        metaFp: version?.metaFp ?? "",
        contentHash: version?.contentHash ?? null,
        hadReport: seat.reportState === "ready" || seat.reportState === "partial",
      };
    },
    [seatVersionsByKey],
  );

  const seatsBySubagentId = useMemo(
    () => new Map(matrix.seats.map((seat) => [seat.subagentId, seat])),
    [matrix.seats],
  );

  const badgeBySeatKey = useMemo(() => {
    const map = new Map<string, string>();
    matrix.seats.forEach((seat, index) => {
      map.set(seat.key, formatCouncilSeatShortBadge(seat, index, waveRoundByWaveId, isMixedWave));
    });
    return map;
  }, [isMixedWave, matrix.seats, waveRoundByWaveId]);

  // Detect changed or missing reports for the previously focused seat passage.
  const { passageSeatKey, notices } = useMemo<{
    readonly passageSeatKey: string | null;
    readonly notices: ReadonlyArray<CouncilReportChangeNotice>;
  }>(() => {
    const saved = scopeMemory?.passage ?? null;
    if (saved === null) return { passageSeatKey: null, notices: [] };
    const seat = seatsBySubagentId.get(saved.seatId);
    if (seat === undefined || (saved.hadReport && seat.reportState === "missing")) {
      const { seatId, seatIndex, seatTitle } = saved;
      return {
        passageSeatKey: null,
        notices: [{ kind: "missing", seatId, seatIndex, seatTitle }],
      };
    }
    const version = seatVersionsByKey.get(seat.key);
    return {
      passageSeatKey: seat.key,
      notices:
        version !== undefined && isSeatResultSuperseded(saved, version)
          ? [
              {
                kind: "changed",
                seatId: saved.seatId,
                seatIndex: seat.seatIndex,
                seatTitle: seat.title,
              },
            ]
          : [],
    };
  }, [scopeMemory?.passage, seatVersionsByKey, seatsBySubagentId]);

  const savedTopicKey = scopeMemory?.topicKey ?? (scopeKey === null ? storedTopicKey : null);
  const findRow = (topicKey: string | null) => matrix.rows.find((row) => row.topicKey === topicKey);
  const selectedRow =
    findRow(savedTopicKey) ?? findRow(defaultFocus.topicKey) ?? matrix.rows[0] ?? null;

  const savedSeatKey = scopeMemory?.seatKey ?? passageSeatKey;
  const activeSeatKey =
    savedSeatKey !== null && matrix.seats.some((seat) => seat.key === savedSeatKey)
      ? savedSeatKey
      : defaultFocus.seatKey;

  const inputsByKey = useMemo(() => new Map(seats.map((seat) => [seat.agent.key, seat])), [seats]);

  const selectCoordinate = useCallback(
    ({ seatKey, topicKey }: CouncilCoordinate) => {
      const seat = matrix.seats.find((candidate) => candidate.key === seatKey);
      patchCouncilScopeMemory(scopeKey, {
        ...(topicKey !== null ? { topicKey } : {}),
        seatKey,
        ...(seat !== undefined ? { passage: passageFor(seat) } : {}),
      });
      if (topicKey !== null) setCouncilTopicKeyForThread(threadId, topicKey);
    },
    [matrix.seats, passageFor, scopeKey, setCouncilTopicKeyForThread, threadId],
  );

  const jumpToBlockerTarget = useCallback(
    (target: CouncilBlockerTarget) => {
      revealSeat.current = target.seatKey;
      const targetTopic = target.topicKey ?? selectedRow?.topicKey ?? null;
      selectCoordinate({
        seatKey: target.seatKey,
        topicKey: targetTopic,
      });
      if (viewMode === "observatory") {
        setObservatoryDeskOpen(true);
      } else if (targetTopic !== null) {
        setMatrixExpandedTopicKey(targetTopic);
      }
    },
    [selectCoordinate, selectedRow?.topicKey, viewMode],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scroll the focused Reading Desk or inline evidence card into view after a blocker jump commits
  useLayoutEffect(() => {
    const key = revealSeat.current;
    if (key === null) return;
    const card = evidenceCardRefs.current.get(key);
    if (!card) return;
    revealSeat.current = null;
    card
      .querySelector<HTMLElement>("[data-report-seat]")
      ?.scrollIntoView?.({ block: "center", inline: "nearest" });
  });

  const activeBlockerIndex = useMemo(() => {
    if (activeSeatKey === null) return -1;
    return blockerTargets.findIndex((target) => target.seatKey === activeSeatKey);
  }, [activeSeatKey, blockerTargets]);

  const handleNextBlocker = () => {
    if (blockerTargets.length === 0) return;
    const nextIndex = activeBlockerIndex < 0 ? 0 : (activeBlockerIndex + 1) % blockerTargets.length;
    jumpToBlockerTarget(blockerTargets[nextIndex]!);
  };

  const handleSelectBlockerByKey = (seatKey: string) => {
    const target = blockerTargets.find((candidate) => candidate.seatKey === seatKey);
    if (target) jumpToBlockerTarget(target);
  };

  const handleDismissNotices = () => {
    const focused = matrix.seats.find((seat) => seat.key === activeSeatKey);
    patchCouncilScopeMemory(scopeKey, { passage: focused ? passageFor(focused) : null });
  };

  // Auto-collapse ready seats that raised zero findings across every non-summary topic.
  const { activeSeats, silentHelperSeats } = useMemo(() => {
    const substantive: CouncilMatrixSeat[] = [];
    const silentOnly: CouncilMatrixSeat[] = [];
    for (const seat of matrix.seats) {
      if (seat.hasSubstantiveFinding || seat.key === activeSeatKey) {
        substantive.push(seat);
      } else {
        silentOnly.push(seat);
      }
    }
    if (substantive.length === 0) {
      return {
        activeSeats: matrix.seats,
        silentHelperSeats: [] as ReadonlyArray<CouncilMatrixSeat>,
      };
    }
    return { activeSeats: substantive, silentHelperSeats: silentOnly };
  }, [activeSeatKey, matrix.seats]);

  const uncollapsedSeats = showSilentSeats ? matrix.seats : activeSeats;

  const visibleSeatKeys = useMemo(() => {
    if (showAllCappedSeats || uncollapsedSeats.length <= SEAT_STRIP_CAP) {
      return uncollapsedSeats.map((seat) => seat.key);
    }
    const seatBySubagentId = new Map(uncollapsedSeats.map((seat) => [seat.subagentId, seat.key]));
    const prevVisibleKeys = (scopeMemory?.visibleSeatIds ?? [])
      .map((id) => seatBySubagentId.get(id))
      .filter((key): key is string => key !== undefined);
    return selectCappedCouncilSeatKeys(
      uncollapsedSeats,
      SEAT_STRIP_CAP,
      activeSeatKey,
      prevVisibleKeys,
    );
  }, [activeSeatKey, scopeMemory?.visibleSeatIds, showAllCappedSeats, uncollapsedSeats]);

  const visibleSeats = useMemo(() => {
    const keySet = new Set(visibleSeatKeys);
    return uncollapsedSeats.filter((seat) => keySet.has(seat.key));
  }, [uncollapsedSeats, visibleSeatKeys]);

  const { signalCount, totalFindingCount } = useMemo(() => {
    const { findings, lowSignal } = partitionRowsBySignal(matrix.rows);
    return { signalCount: findings.length - lowSignal.length, totalFindingCount: findings.length };
  }, [matrix.rows]);

  const overviewMarks = useMemo<ReadonlyArray<CouncilOverviewMarkSeat>>(
    () =>
      matrix.seats.map((seat) => ({
        key: seat.key,
        seatIndex: seat.seatIndex,
        title: seat.title,
        kind: visualStateOfSeat(seat),
        selected: seat.key === activeSeatKey,
      })),
    [activeSeatKey, matrix.seats],
  );

  const blockerJumpItems = useMemo(
    () =>
      blockerTargets.map((target) => ({
        seatKey: target.seatKey,
        taskId: target.subagentId,
        seatIndex: target.seatIndex,
        seatTitle: target.seatTitle,
        findingLabel: target.findingLabel,
        selected: target.seatKey === activeSeatKey,
      })),
    [activeSeatKey, blockerTargets],
  );

  const isCapped = uncollapsedSeats.length > SEAT_STRIP_CAP;
  const showToolbar =
    rounds.length >= 2 ||
    roundDelta !== null ||
    totalFindingCount > 0 ||
    silentHelperSeats.length > 0 ||
    isCapped ||
    blockerTargets.length > 0;
  const context: CouncilViewContext = {
    matrix,
    inputsByKey,
    badgeBySeatKey,
    loneBlockerSet,
    activeSeatKey,
    roundDelta,
    currentRoundNumber,
    previousRoundNumber,
    cardRefs: evidenceCardRefs,
    onSelectCoordinate: selectCoordinate,
    onInspectSeat,
    onOpenRawReport,
    onCompareTopicInRaw,
  };

  return (
    <section
      aria-label={
        viewMode === "observatory" ? t("Council observatory") : t("Council verdict matrix")
      }
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
      data-council-view-mode={viewMode}
      data-council-scope-key={scopeKey ?? undefined}
    >
      {showToolbar ? (
        <div
          className="syn-council-toolbar"
          role="region"
          aria-label={t("Council filters and rounds")}
          data-council-toolbar="true"
        >
          <div className="syn-council-toolbar-left">
            <CouncilRoundPills rounds={rounds} onSelectRound={onSelectRound}>
              {followUpWave !== null ? (
                <button
                  type="button"
                  className="syn-council-round-pill syn-council-round-pill-merge"
                  data-council-merge-followup={followUpWave.waveId}
                  onClick={() => onMergeFollowUpWave(followUpWave.waveId)}
                >
                  {t("+{count} in R{round}", {
                    count: followUpWave.seatCount,
                    round: followUpWave.roundNumber,
                  })}
                </button>
              ) : null}
              {!isMixedWave && allWavesSeatCount > matrix.seats.length ? (
                <button
                  type="button"
                  className="syn-council-round-pill"
                  data-council-all-waves="true"
                  onClick={onSelectAllWaves}
                >
                  {t("All waves ({count})", { count: allWavesSeatCount })}
                </button>
              ) : null}
            </CouncilRoundPills>
            <CouncilDeltaPills roundDelta={roundDelta} />

            {totalFindingCount > 0 ? (
              <div
                className="syn-council-filter-seg"
                role="group"
                aria-label={t("Filter findings")}
              >
                <button
                  type="button"
                  className="syn-council-filter-btn"
                  aria-pressed={signalFilter === "signal"}
                  data-council-signal-filter="signal"
                  onClick={() => setSignalFilter("signal")}
                >
                  {t("Signal ({count})", { count: signalCount })}
                </button>
                <button
                  type="button"
                  className="syn-council-filter-btn"
                  aria-pressed={signalFilter === "all"}
                  data-council-signal-filter="all"
                  onClick={() => setSignalFilter("all")}
                >
                  {t("All ({count})", { count: totalFindingCount })}
                </button>
              </div>
            ) : null}
          </div>

          <div className="syn-council-toolbar-right">
            {silentHelperSeats.length > 0 ? (
              <button
                type="button"
                className="syn-council-silent-pill"
                aria-pressed={showSilentSeats}
                data-council-silent-toggle="true"
                onClick={toggleShowSilentSeats}
              >
                {showSilentSeats
                  ? t("Hide {count} silent seats", { count: silentHelperSeats.length })
                  : silentHelperSeats.length === 1
                    ? t("1 silent seat hidden (SILENT ≠ PASS)")
                    : t("{count} silent seats hidden (SILENT ≠ PASS)", {
                        count: silentHelperSeats.length,
                      })}
              </button>
            ) : null}

            {viewMode === "matrix" && isCapped ? (
              <button
                type="button"
                className="syn-council-round-pill"
                data-council-expand-seats="true"
                onClick={() => setShowAllCappedSeats((prev) => !prev)}
              >
                {showAllCappedSeats
                  ? t("Show exceptions & top {count}", { count: SEAT_STRIP_CAP })
                  : t("Show all {count} seats", { count: uncollapsedSeats.length })}
              </button>
            ) : null}

            <NextBlockerButton
              activeIndex={activeBlockerIndex}
              total={blockerTargets.length}
              onNext={handleNextBlocker}
            />
          </div>
        </div>
      ) : null}

      <CouncilResolvedTopics
        roundDelta={roundDelta}
        previousRoundNumber={previousRoundNumber}
        onSelect={onSelectResolvedTopic}
      />
      <CouncilOverviewBar
        marks={overviewMarks}
        showMarks={false}
        blockers={blockerJumpItems}
        onSelectBlocker={handleSelectBlockerByKey}
      />
      <CouncilChangeNotices notices={notices} onDismiss={handleDismissNotices} />
      <CouncilOverlaps collisions={workingSetCollisions} />

      <div className="syn-council-body" ref={bodyRef}>
        {viewMode === "observatory" ? (
          <CouncilObservatory
            context={context}
            visibleSeats={uncollapsedSeats}
            activeTopicKey={selectedRow?.topicKey ?? null}
            signalFilter={signalFilter}
            deskOpen={observatoryDeskOpen}
            deskScrollRef={evidenceScrollElRef}
            onDeskOpenChange={setObservatoryDeskOpen}
            onShowAllSignals={() => setSignalFilter("all")}
          />
        ) : (
          <div className="syn-council-matrix-layout">
            <CompactFindingsMatrix
              context={context}
              visibleSeats={visibleSeats}
              selectedTopicKey={selectedRow?.topicKey ?? null}
              expandedTopicKey={matrixExpandedTopicKey}
              signalFilter={signalFilter}
              scrollRef={matrixScrollElRef}
              onToggleExpandTopic={setMatrixExpandedTopicKey}
              onShowAllSignals={() => setSignalFilter("all")}
            />
          </div>
        )}
      </div>
    </section>
  );
}

import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Columns2,
  Eye,
} from "lucide-react";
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
  buildCouncilMatrix,
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  resolveDefaultCouncilFocus,
  selectCappedCouncilSeatKeys,
  selectCouncilBlockerTargets,
  type CouncilBlockerTarget,
  type CouncilCellSeverity,
  type CouncilCellStance,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
} from "../../state/councilMatrix.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  formatSeatIdentityBadge,
  isSeatResultSuperseded,
  patchCouncilScopeMemory,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  subscribeCouncilScopeMemory,
  type CouncilReportChangeNotice,
  type CouncilSignalFilter,
  type SavedCouncilPassage,
  type SeatResultVersion,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import { truncatePreview } from "../../state/valueHelpers.ts";
import {
  CouncilChangeNotices,
  CouncilHeroHeader,
  CouncilOverviewBar,
  type CouncilOverviewMarkSeat,
  type CouncilRoundTabItem,
  type CouncilVisualStateKind,
} from "./CouncilHandoffParts.tsx";
import { CouncilObservatory } from "./CouncilObservatory.tsx";
import {
  SeverityPill,
  formatCouncilSeatShortBadge,
  resolveDistinctEvidenceExcerpt,
} from "./CouncilReadingDesk.tsx";

export type CouncilVerdictMatrixSeatInput = CouncilMatrixInput;

export interface CouncilWorkingSetCollision {
  readonly path: string;
  readonly seatTitles: ReadonlyArray<string>;
}

export interface CouncilFollowUpWaveOption {
  readonly waveId: string;
  readonly roundNumber: number;
  readonly seatCount: number;
}

export interface CouncilVerdictMatrixProps {
  readonly threadId: string;
  readonly threadTitle?: string | null | undefined;
  readonly seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>;
  readonly viewMode?: "observatory" | "matrix" | undefined;
  readonly precomputedMatrix?: CouncilMatrixData | undefined;
  readonly scopeKey?: string | null | undefined;
  readonly hideHeroHeader?: boolean | undefined;
  readonly seatVersionsByKey?: ReadonlyMap<string, SeatResultVersion> | undefined;
  readonly externalChangeNotices?: ReadonlyArray<CouncilReportChangeNotice> | undefined;
  readonly onDismissExternalNotices?: (() => void) | undefined;
  readonly rounds?: ReadonlyArray<CouncilRoundTabItem> | undefined;
  readonly waveRoundByWaveId?: ReadonlyMap<string, number> | undefined;
  readonly isMixedWave?: boolean | undefined;
  readonly allWavesSeatCount?: number | undefined;
  readonly followUpWave?: CouncilFollowUpWaveOption | null | undefined;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly workingSetCollisions?: ReadonlyArray<CouncilWorkingSetCollision> | undefined;
  readonly onSelectRound?: ((waveId: string) => void) | undefined;
  readonly onSelectAllWaves?: (() => void) | undefined;
  readonly onMergeFollowUpWave?: ((waveId: string) => void) | undefined;
  readonly onSelectResolvedTopic?: ((topicKey: string) => void) | undefined;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
}

const SEAT_STRIP_CAP = 16;

function visualStateOfSeat(seat: CouncilMatrixSeat): CouncilVisualStateKind {
  if (seat.exceptionKind === "approval") return "approval";
  if (seat.exceptionKind === "failed") return "failed";
  if (seat.exceptionKind === "blocking") return "blocking";
  if (seat.reportState === "pending" || seat.reportState === "missing") return "pending";
  return "completed";
}

function formatCompactSeatHeaderLabel(seat: CouncilMatrixSeat): string {
  const cleaned = seat.title
    .replace(/^Seat\s+\d+\s*[-:·]?\s*/iu, "")
    .replace(/\s+[-·—–]\s+.+$/u, "")
    .trim();
  return truncatePreview(cleaned || seat.title, 14) ?? seat.title;
}

/** Distinct geometric glyph per cell stance & severity so silent is never confused with pass. */
function MatrixCellGlyph({
  severity,
  stance,
}: {
  readonly severity: CouncilCellSeverity;
  readonly stance: CouncilCellStance;
}) {
  if (stance === "silent" || severity === "na") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="silent"
      >
        <circle cx={7} cy={7} r={4.2} fill="none" stroke="currentColor" strokeWidth={1.25} />
      </svg>
    );
  }
  if (stance === "explicit_pass" || severity === "pass") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="pass"
      >
        <path
          d="M2.8 7.4L5.8 10.2L11.4 3.8"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (severity === "blocker") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="blocker"
      >
        <path
          d="M2.5 9.8L7 4.2L11.5 9.8"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
    );
  }
  if (severity === "major" || severity === "risk") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph={severity}
      >
        <path
          d="M7 1.8L12.2 7L7 12.2L1.8 7Z"
          fill="currentColor"
          fillOpacity={0.22}
          stroke="currentColor"
          strokeWidth={1.5}
        />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 14 14"
      width={13}
      height={13}
      aria-hidden="true"
      focusable="false"
      data-cell-glyph={severity}
    >
      <circle cx={7} cy={7} r={2.8} fill="currentColor" />
    </svg>
  );
}

function bestSeatForTopicRow(matrix: CouncilMatrixData, row: CouncilMatrixTopicRow): string | null {
  if (row.uniqueEscalationSeatKey !== null) return row.uniqueEscalationSeatKey;
  let bestKey: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const seat of matrix.seats) {
    const cell = row.cellsBySeatKey[seat.key];
    if (!cell || cell.stance === "silent") continue;
    const rank = councilSeverityRank(cell.severity);
    if (rank < bestRank) {
      bestRank = rank;
      bestKey = seat.key;
    }
  }
  return bestKey ?? matrix.seats[0]?.key ?? null;
}

function compactCellCode(
  severity: CouncilCellSeverity,
  stance: CouncilCellStance,
  compact: boolean,
  t: Translator,
): string | null {
  if (stance === "silent") return null;
  if (stance === "explicit_pass") return compact ? null : t("PASS");
  if (!compact) return formatCouncilSeverityLabel(severity, t);
  switch (severity) {
    case "blocker":
      return "B";
    case "major":
      return "M";
    case "risk":
      return "R";
    case "minor":
    case "note":
      return null;
    default:
      return null;
  }
}

function InlineEvidenceTray({
  row,
  seats,
  inputsByKey,
  focusedSeatKey,
  loneBlockerSeatKeys,
  badgeBySeatKey,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  cardRefs,
  onSelectSeat,
  onInspectSeat,
  onOpenRawReport,
  onCompareTopicInRaw,
}: {
  readonly row: CouncilMatrixTopicRow;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly focusedSeatKey: string | null;
  readonly loneBlockerSeatKeys: ReadonlySet<string>;
  readonly badgeBySeatKey: ReadonlyMap<string, string>;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly cardRefs?: React.MutableRefObject<Map<string, HTMLElement>> | undefined;
  readonly onSelectSeat: (seat: CouncilMatrixSeat) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
}) {
  const t = useT("council");
  const [silentOpen, setSilentOpen] = useState(false);

  const { raisedEntries, explicitPassEntries, silentEntries, unavailableEntries } = useMemo(() => {
    const raised: Array<{
      readonly seat: CouncilMatrixSeat;
      readonly cell: NonNullable<CouncilMatrixTopicRow["cellsBySeatKey"][string]>;
      readonly order: number;
    }> = [];
    const passed: typeof raised = [];
    const silent: typeof raised = [];
    const unavailable: typeof raised = [];

    seats.forEach((seat, order) => {
      const cell = row.cellsBySeatKey[seat.key];
      if (!cell) return;
      if (seat.reportState !== "ready") {
        unavailable.push({ seat, cell, order });
      } else if (cell.stance === "raised") {
        raised.push({ seat, cell, order });
      } else if (cell.stance === "explicit_pass") {
        passed.push({ seat, cell, order });
      } else {
        silent.push({ seat, cell, order });
      }
    });

    raised.sort(
      (left, right) =>
        councilSeverityRank(left.cell.severity) - councilSeverityRank(right.cell.severity) ||
        Number(loneBlockerSeatKeys.has(right.seat.key)) -
          Number(loneBlockerSeatKeys.has(left.seat.key)) ||
        left.order - right.order,
    );

    return {
      raisedEntries: raised,
      explicitPassEntries: passed,
      silentEntries: silent,
      unavailableEntries: unavailable,
    };
  }, [loneBlockerSeatKeys, row.cellsBySeatKey, seats]);

  const deltaStatus = roundDelta?.statusByTopicKey[row.topicKey] ?? null;
  const primarySeat =
    seats.find((seat) => seat.key === focusedSeatKey) ??
    raisedEntries[0]?.seat ??
    explicitPassEntries[0]?.seat ??
    seats[0] ??
    null;

  const renderInlineEntry = (
    entry: (typeof raisedEntries)[number],
    sectionKind: "raised" | "explicit_pass",
  ) => {
    const { seat, cell } = entry;
    const isFocused = focusedSeatKey === seat.key;
    const badge = badgeBySeatKey.get(seat.key) ?? formatSeatIdentityBadge(seat.seatIndex, t);
    const input = inputsByKey.get(seat.key);
    const cellLabel = formatCouncilCellLabel(cell, row.topicKey, t);
    const { showLabel, bodyText } = resolveDistinctEvidenceExcerpt(cellLabel, cell.excerpt);
    const isLoneBlocker =
      sectionKind === "raised" && cell.severity === "blocker" && loneBlockerSeatKeys.has(seat.key);

    return (
      <article
        key={seat.key}
        ref={(node) => {
          if (!cardRefs) return;
          if (node) cardRefs.current.set(seat.key, node);
          else cardRefs.current.delete(seat.key);
        }}
        className="syn-matrix-inline-item"
        style={seatColorStyle(seat.providerColorVar)}
        data-evidence-seat-key={seat.key}
        data-evidence-stance={cell.stance}
        data-focused-passage={isFocused ? "true" : undefined}
        data-lone-blocker={isLoneBlocker ? "true" : undefined}
        onClick={() => onSelectSeat(seat)}
      >
        <div className="syn-matrix-inline-head">
          <span className="syn-council-dot" aria-hidden="true" />
          {badge !== null ? <span className="syn-council-seat-num">{badge}</span> : null}
          <span className="syn-matrix-inline-seat">{seat.title}</span>
          {isLoneBlocker ? (
            <span className="syn-council-lone-chip" data-lone-blocker-chip="true">
              {t("LONE BLOCKER")}
            </span>
          ) : null}
          <SeverityPill severity={cell.severity} />
          <span className="syn-matrix-inline-actions">
            {input ? (
              <button
                type="button"
                className="syn-council-link-btn"
                data-report-seat={seat.subagentId}
                aria-label={t("Inspect {title}", { title: seat.title })}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectSeat(seat);
                  onInspectSeat(input.agent);
                }}
              >
                <Eye size={12} aria-hidden="true" />
                {t("Inspect seat")}
              </button>
            ) : null}
            {onOpenRawReport ? (
              <button
                type="button"
                className="syn-council-link-btn"
                data-raw-report-seat={seat.subagentId}
                aria-label={t("Open {seat} report", { seat: seat.title })}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectSeat(seat);
                  onOpenRawReport(seat, row.topicKey);
                }}
              >
                <Columns2 size={12} aria-hidden="true" />
                {t("Raw report")}
              </button>
            ) : null}
          </span>
        </div>
        {showLabel ? <p className="syn-council-evidence-label">{cellLabel}</p> : null}
        {bodyText !== null ? <p className="syn-council-evidence-text">{bodyText}</p> : null}
        {cell.codeSnippet ? (
          <pre className="syn-council-code">
            <code>{cell.codeSnippet}</code>
          </pre>
        ) : null}
      </article>
    );
  };

  return (
    <div
      className="syn-matrix-inline-tray"
      data-matrix-inline-evidence={row.topicKey}
      role="region"
      aria-label={t("Evidence for {topic}", {
        topic: formatCouncilTopicLabel(row.topicKey, row.topicLabel, t),
      })}
    >
      {raisedEntries.length > 0 ? (
        <div className="syn-matrix-inline-list" data-reading-desk-section="raised">
          {raisedEntries.map((entry) => renderInlineEntry(entry, "raised"))}
        </div>
      ) : null}

      {explicitPassEntries.length > 0 ? (
        <div className="syn-matrix-inline-list" data-reading-desk-section="explicit_pass">
          <div className="syn-council-desk-section-head syn-council-mono">
            <span>{t("Explicit clearances")}</span>
            <span className="syn-council-desk-count">{explicitPassEntries.length}</span>
          </div>
          {explicitPassEntries.map((entry) => renderInlineEntry(entry, "explicit_pass"))}
        </div>
      ) : null}

      {unavailableEntries.length > 0 ? (
        <div className="syn-matrix-inline-meta" data-reading-desk-section="unavailable">
          <span className="syn-council-mono">{t("Not reported")}:</span>{" "}
          {unavailableEntries
            .map(
              ({ seat, cell }) =>
                `${seat.title} (${formatCouncilCellLabel(cell, row.topicKey, t)})`,
            )
            .join(" · ")}
        </div>
      ) : null}

      <div className="syn-matrix-inline-foot">
        {silentEntries.length > 0 ? (
          <div className="syn-matrix-inline-silent" data-reading-desk-section="silent">
            <button
              type="button"
              className="syn-council-silent-toggle"
              aria-expanded={silentOpen}
              data-silent-disclosure="true"
              onClick={() => setSilentOpen((prev) => !prev)}
            >
              {silentOpen ? (
                <ChevronDown size={13} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} aria-hidden="true" />
              )}
              <span>
                {silentEntries.length === 1
                  ? t("{count} seat did not raise this topic (SILENT ≠ PASS)", { count: 1 })
                  : t("{count} seats did not raise this topic (SILENT ≠ PASS)", {
                      count: silentEntries.length,
                    })}
              </span>
            </button>
            {silentOpen ? (
              <span className="syn-matrix-inline-silent-names" data-silent-seats-list="true">
                {silentEntries.map(({ seat }) => seat.title).join(" · ")}
              </span>
            ) : null}
          </div>
        ) : (
          <span />
        )}

        <div className="syn-matrix-inline-foot-right">
          {deltaStatus !== null && currentRoundNumber != null && previousRoundNumber != null ? (
            <span className="syn-council-mono syn-matrix-inline-delta">
              {deltaStatus === "new"
                ? t("New in R{current} · Not raised in R{previous}", {
                    current: currentRoundNumber,
                    previous: previousRoundNumber,
                  })
                : t("Persistent from R{previous} to R{current}", {
                    previous: previousRoundNumber,
                    current: currentRoundNumber,
                  })}
            </span>
          ) : null}

          {onCompareTopicInRaw && raisedEntries.length >= 2 ? (
            <button
              type="button"
              className="syn-council-link-btn syn-matrix-raw-cta"
              data-open-raw-columns="true"
              onClick={() =>
                onCompareTopicInRaw(
                  row.topicKey,
                  raisedEntries.map((entry) => entry.seat.key),
                )
              }
            >
              <Columns2 size={13} aria-hidden="true" />
              {t("Compare {count} seats in Raw Columns", { count: raisedEntries.length })}
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          ) : onOpenRawReport && primarySeat ? (
            <button
              type="button"
              className="syn-council-link-btn syn-matrix-raw-cta"
              data-open-raw-columns="true"
              onClick={() => onOpenRawReport(primarySeat, row.topicKey)}
            >
              <Columns2 size={13} aria-hidden="true" />
              {t("Open in Raw Columns")}
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function CompactFindingsMatrix({
  matrix,
  visibleSeats,
  inputsByKey,
  selectedTopicKey,
  selectedSeatKey,
  expandedTopicKey,
  signalFilter,
  loneBlockerSet,
  badgeBySeatKey,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  scrollRef,
  cardRefs,
  onScroll,
  onToggleExpandTopic,
  onShowAllSignals,
  onSelectCoordinate,
  onInspectSeat,
  onOpenRawReport,
  onCompareTopicInRaw,
}: {
  readonly matrix: CouncilMatrixData;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly selectedTopicKey: string | null;
  readonly selectedSeatKey: string | null;
  readonly expandedTopicKey: string | null;
  readonly signalFilter: CouncilSignalFilter;
  readonly loneBlockerSet: ReadonlySet<string>;
  readonly badgeBySeatKey: ReadonlyMap<string, string>;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly cardRefs: React.MutableRefObject<Map<string, HTMLElement>>;
  readonly onScroll: (scrollTop: number) => void;
  readonly onToggleExpandTopic: (topicKey: string | null) => void;
  readonly onShowAllSignals: () => void;
  readonly onSelectCoordinate: (coord: {
    readonly topicKey: string;
    readonly seatKey: string | null;
  }) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
}) {
  const t = useT("council");
  const isDenseSeats = visibleSeats.length > 6;
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, visibleSeats.length)),
  } as CSSProperties;

  const { convergingRows, loneHighRows, otherRows } = useMemo(() => {
    const converging: CouncilMatrixTopicRow[] = [];
    const loneHigh: CouncilMatrixTopicRow[] = [];
    const other: CouncilMatrixTopicRow[] = [];

    for (const row of matrix.rows) {
      if (row.topicKey === "bucket:summary") {
        other.push(row);
      } else if (row.signalKind === "converging") {
        converging.push(row);
      } else if (row.signalKind === "lone_high") {
        loneHigh.push(row);
      } else {
        other.push(row);
      }
    }

    return { convergingRows: converging, loneHighRows: loneHigh, otherRows: other };
  }, [matrix.rows]);

  const hasPrioritySignal = convergingRows.length > 0 || loneHighRows.length > 0;
  const showOtherLane = signalFilter === "all" || !hasPrioritySignal;
  const hiddenOtherCount = showOtherLane ? 0 : otherRows.length;

  const renderRow = (row: CouncilMatrixTopicRow) => {
    const isSelectedRow = row.topicKey === selectedTopicKey;
    const isExpanded = row.topicKey === expandedTopicKey;
    const displayTopic = formatCouncilTopicLabel(row.topicKey, row.topicLabel, t);
    const deltaStatus = roundDelta?.statusByTopicKey[row.topicKey] ?? null;
    const provenanceParts: string[] = [];
    if (row.sectionLabel && row.sectionLabel.toLowerCase() !== row.topicLabel.toLowerCase()) {
      provenanceParts.push(t("from {section}", { section: row.sectionLabel }));
    }
    if (row.fileAnchor) provenanceParts.push(row.fileAnchor);
    const provenanceText = provenanceParts.length > 0 ? provenanceParts.join(" · ") : null;

    const escalatorBadge =
      row.uniqueEscalationSeatKey !== null
        ? (badgeBySeatKey.get(row.uniqueEscalationSeatKey) ?? null)
        : null;
    const denominator = Math.max(1, row.activeSeatCount || visibleSeats.length);
    const ratioPct = Math.min(100, Math.round((row.raisedCount / denominator) * 100));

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
                seatKey: bestSeatForTopicRow(matrix, row),
              });
              onToggleExpandTopic(isExpanded ? null : row.topicKey);
            }}
          >
            <span className="syn-council-topic-main">
              <span className="syn-council-topic-title-line">
                <span className="syn-council-topic-label">{displayTopic}</span>
                {deltaStatus !== null ? (
                  <span className="syn-council-delta-badge" data-topic-delta={deltaStatus}>
                    {deltaStatus === "new" ? t("NEW") : t("PERSISTENT")}
                  </span>
                ) : null}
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
                {row.highestSeverity === "blocker"
                  ? t("LONE BLOCKER")
                  : row.highestSeverity === "major"
                    ? t("LONE MAJOR")
                    : t("LONE RISK")}
              </span>
            ) : (
              <div className="syn-council-signal-stack">
                <span className="syn-council-signal-top">
                  <span className="syn-council-signal-ratio">
                    {row.raisedCount}/{denominator}
                  </span>
                  <span className="syn-obs-coverage-bar" aria-hidden="true">
                    <span
                      className="syn-obs-coverage-fill"
                      data-severity={row.highestSeverity}
                      style={{ width: `${ratioPct}%` }}
                    />
                  </span>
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
            const isSelectedCell = isSelectedRow && seat.key === selectedSeatKey;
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
                <MatrixCellGlyph severity={severity} stance={stance} />
                {codeText !== null ? (
                  <span className="syn-council-cell-code">{codeText}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        {isExpanded ? (
          <InlineEvidenceTray
            row={row}
            seats={matrix.seats}
            inputsByKey={inputsByKey}
            focusedSeatKey={selectedSeatKey}
            loneBlockerSeatKeys={loneBlockerSet}
            badgeBySeatKey={badgeBySeatKey}
            roundDelta={roundDelta}
            currentRoundNumber={currentRoundNumber}
            previousRoundNumber={previousRoundNumber}
            cardRefs={cardRefs}
            onSelectSeat={(seat) =>
              onSelectCoordinate({
                seatKey: seat.key,
                topicKey: row.topicKey,
              })
            }
            onInspectSeat={onInspectSeat}
            onOpenRawReport={onOpenRawReport}
            onCompareTopicInRaw={onCompareTopicInRaw}
          />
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
      <div
        ref={scrollRef}
        className="syn-council-matrix-scroll"
        style={gridStyle}
        onScroll={(event) => onScroll(event.currentTarget.scrollTop)}
      >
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
                data-focused-seat={seat.key === selectedSeatKey ? "true" : undefined}
                onClick={() => {
                  if (input) onInspectSeat(input.agent);
                }}
              >
                <span className="syn-council-dot" aria-hidden="true" />
                <span className="syn-council-head-seat-badge">{badge}</span>
                {isDenseSeats ? null : (
                  <span className="syn-council-head-seat-name">
                    {formatCompactSeatHeaderLabel(seat)}
                  </span>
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

export function CouncilVerdictMatrix({
  threadId,
  threadTitle,
  seats,
  viewMode = "observatory",
  precomputedMatrix,
  scopeKey: explicitScopeKey,
  hideHeroHeader = false,
  seatVersionsByKey: explicitVersionsByKey,
  externalChangeNotices,
  onDismissExternalNotices,
  rounds,
  waveRoundByWaveId,
  isMixedWave = false,
  allWavesSeatCount,
  followUpWave = null,
  roundDelta = null,
  currentRoundNumber = null,
  previousRoundNumber = null,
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
  const matrix = useMemo(
    () => precomputedMatrix ?? buildCouncilMatrix(seats),
    [precomputedMatrix, seats],
  );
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

  const effectiveScopeKey = useMemo(() => {
    if (explicitScopeKey !== undefined) return explicitScopeKey;
    return (
      resolveCouncilScopeKey({
        threadId,
        candidateEntries: seats.map((seat) => seat.agent),
      })?.key ?? null
    );
  }, [explicitScopeKey, seats, threadId]);

  const effectiveVersionsByKey = useMemo<ReadonlyMap<string, SeatResultVersion>>(() => {
    if (explicitVersionsByKey !== undefined) return explicitVersionsByKey;
    const map = new Map<string, SeatResultVersion>();
    for (const seat of seats) {
      const hasContent = seat.reportMarkdown.trim().length > 0 || seat.structuredResult !== null;
      map.set(seat.agent.key, {
        metaFp: computeSeatMetaFingerprint(seat.agent),
        contentHash: hasContent
          ? computeReportContentHash(seat.reportMarkdown, undefined, seat.structuredResult)
          : null,
      });
    }
    return map;
  }, [explicitVersionsByKey, seats]);

  const [showAllCappedSeats, setShowAllCappedSeats] = useState(false);
  const [observatoryDeskOpen, setObservatoryDeskOpen] = useState(false);
  const [matrixExpandedTopicKey, setMatrixExpandedTopicKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const revealSeat = useRef<string | null>(null);
  const matrixScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceCardRefs = useRef<Map<string, HTMLElement>>(new Map());

  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(effectiveScopeKey),
    () => null,
  );

  const signalFilter: CouncilSignalFilter = scopeMemory?.signalFilter ?? "signal";
  const showSilentSeats = scopeMemory?.showSilentSeats === true;

  const setSignalFilter = useCallback(
    (next: CouncilSignalFilter) => {
      patchCouncilScopeMemory(effectiveScopeKey, { signalFilter: next });
    },
    [effectiveScopeKey],
  );

  const toggleShowSilentSeats = useCallback(() => {
    patchCouncilScopeMemory(effectiveScopeKey, { showSilentSeats: !showSilentSeats });
  }, [effectiveScopeKey, showSilentSeats]);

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
  const reconciliation = useMemo(() => {
    const noticesBySeatId = new Map<string, CouncilReportChangeNotice>();
    let survivingPassageSeatKey: string | null = null;
    const savedPassage = scopeMemory?.passage ?? null;
    if (savedPassage !== null) {
      const currentSeat = seatsBySubagentId.get(savedPassage.seatId);
      const currentVersion = currentSeat ? effectiveVersionsByKey.get(currentSeat.key) : undefined;
      if (
        currentSeat === undefined ||
        (savedPassage.hadReport && currentSeat.reportState === "missing")
      ) {
        noticesBySeatId.set(savedPassage.seatId, {
          kind: "missing",
          seatId: savedPassage.seatId,
          seatIndex: savedPassage.seatIndex,
          seatTitle: savedPassage.seatTitle,
        });
      } else if (
        currentVersion !== undefined &&
        isSeatResultSuperseded(savedPassage, currentVersion)
      ) {
        survivingPassageSeatKey = currentSeat.key;
        noticesBySeatId.set(savedPassage.seatId, {
          kind: "changed",
          seatId: savedPassage.seatId,
          seatIndex: currentSeat.seatIndex,
          seatTitle: currentSeat.title,
        });
      } else {
        survivingPassageSeatKey = currentSeat.key;
      }
    }
    return {
      passageSeatKey: survivingPassageSeatKey,
      notices: [...noticesBySeatId.values()],
    };
  }, [effectiveVersionsByKey, scopeMemory?.passage, seatsBySubagentId]);

  const savedTopicKey =
    scopeMemory?.topicKey ?? (effectiveScopeKey === null ? storedTopicKey : null);
  const selectedRow =
    (savedTopicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === savedTopicKey)) ??
    (defaultFocus.topicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === defaultFocus.topicKey)) ??
    matrix.rows[0] ??
    null;

  const savedSeatKey = scopeMemory?.seatKey ?? reconciliation.passageSeatKey;
  const activeSeatKey =
    savedSeatKey !== null && matrix.seats.some((seat) => seat.key === savedSeatKey)
      ? savedSeatKey
      : defaultFocus.seatKey;

  const inputsByKey = useMemo(() => new Map(seats.map((seat) => [seat.agent.key, seat])), [seats]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restore the nested scrollers before the first paint of a revisited wave
  useLayoutEffect(() => {
    const saved = readCouncilScopeMemory(effectiveScopeKey);
    if (bodyRef.current) bodyRef.current.scrollTop = saved?.bodyScrollTop ?? 0;
    if (matrixScrollElRef.current)
      matrixScrollElRef.current.scrollLeft = saved?.matrixScrollLeft ?? 0;
    if (saved?.matrixScrollTop !== undefined && matrixScrollElRef.current) {
      matrixScrollElRef.current.scrollTop = saved.matrixScrollTop;
    }
    if (saved?.evidenceScrollTop !== undefined && evidenceScrollElRef.current) {
      evidenceScrollElRef.current.scrollTop = saved.evidenceScrollTop;
    }
  }, [effectiveScopeKey]);

  const selectCoordinate = useCallback(
    ({
      seatKey,
      topicKey,
    }: {
      readonly seatKey: string | null;
      readonly topicKey: string | null;
    }) => {
      const seat =
        seatKey === null ? undefined : matrix.seats.find((candidate) => candidate.key === seatKey);
      const passage: SavedCouncilPassage | undefined = seat
        ? {
            seatId: seat.subagentId,
            seatIndex: seat.seatIndex,
            seatTitle: seat.title,
            metaFp: effectiveVersionsByKey.get(seat.key)?.metaFp ?? "",
            contentHash: effectiveVersionsByKey.get(seat.key)?.contentHash ?? null,
            hadReport: seat.reportState === "ready",
          }
        : undefined;
      patchCouncilScopeMemory(effectiveScopeKey, {
        ...(topicKey !== null ? { topicKey } : {}),
        seatKey,
        ...(passage !== undefined ? { passage } : {}),
      });
      if (topicKey !== null) {
        setCouncilTopicKeyForThread(threadId, topicKey);
      }
    },
    [
      effectiveScopeKey,
      effectiveVersionsByKey,
      matrix.seats,
      setCouncilTopicKeyForThread,
      threadId,
    ],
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
    const focused = activeSeatKey
      ? matrix.seats.find((seat) => seat.key === activeSeatKey)
      : undefined;
    if (focused) {
      const version = effectiveVersionsByKey.get(focused.key);
      patchCouncilScopeMemory(effectiveScopeKey, {
        passage: {
          seatId: focused.subagentId,
          seatIndex: focused.seatIndex,
          seatTitle: focused.title,
          metaFp: version?.metaFp ?? "",
          contentHash: version?.contentHash ?? null,
          hadReport: focused.reportState === "ready",
        },
      });
    } else if (scopeMemory?.passage) {
      patchCouncilScopeMemory(effectiveScopeKey, { passage: null });
    }
    onDismissExternalNotices?.();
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
    const nonSummary = matrix.rows.filter((row) => row.topicKey !== "bucket:summary");
    const priority = nonSummary.filter(
      (row) => row.signalKind === "converging" || row.signalKind === "lone_high",
    );
    return { signalCount: priority.length, totalFindingCount: nonSummary.length };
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

  const failedCount = matrix.seats.filter((seat) => seat.exceptionKind === "failed").length;
  const approvalCount = matrix.seats.filter((seat) => seat.exceptionKind === "approval").length;

  const combinedNotices = useMemo(() => {
    const map = new Map<string, CouncilReportChangeNotice>();
    for (const notice of externalChangeNotices ?? []) {
      map.set(`${notice.kind}:${notice.seatId}`, notice);
    }
    for (const notice of reconciliation.notices) {
      map.set(`${notice.kind}:${notice.seatId}`, notice);
    }
    return [...map.values()];
  }, [externalChangeNotices, reconciliation.notices]);

  const showToolbar =
    (rounds !== undefined && rounds.length >= 2 && onSelectRound !== undefined) ||
    roundDelta !== null ||
    totalFindingCount > 0 ||
    silentHelperSeats.length > 0 ||
    uncollapsedSeats.length > SEAT_STRIP_CAP ||
    blockerTargets.length > 0;

  return (
    <section
      aria-label={
        viewMode === "observatory" ? t("Council observatory") : t("Council verdict matrix")
      }
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
      data-council-view-mode={viewMode}
      data-council-scope-key={effectiveScopeKey ?? undefined}
    >
      {hideHeroHeader ? null : (
        <CouncilHeroHeader
          threadTitle={threadTitle}
          roundSummary={matrix.roundSummary}
          activeBlockerIndex={activeBlockerIndex}
          totalBlockerTargets={blockerTargets.length}
          onNextBlocker={handleNextBlocker}
        />
      )}

      {showToolbar ? (
        <div
          className="syn-council-toolbar"
          role="region"
          aria-label={t("Council filters and rounds")}
          data-council-toolbar="true"
        >
          <div
            className="syn-council-toolbar-left"
            data-council-rounds-bar={
              rounds && rounds.length >= 2 && onSelectRound ? "true" : undefined
            }
          >
            {rounds && rounds.length >= 2 && onSelectRound ? (
              <div
                className="syn-council-round-pills"
                role="group"
                aria-label={t("Select council round")}
              >
                {rounds.map((round) => (
                  <button
                    key={round.waveId}
                    type="button"
                    className="syn-council-round-pill"
                    aria-pressed={round.active}
                    data-council-round-pill={round.waveId}
                    data-round-number={String(round.roundNumber)}
                    title={round.label}
                    onClick={() => onSelectRound(round.waveId)}
                  >
                    <span className="syn-council-round-code">
                      {t("R{round}", { round: round.roundNumber })}
                    </span>
                    <span className="syn-council-round-seats">{round.seatCount}</span>
                  </button>
                ))}
                {followUpWave !== null && onMergeFollowUpWave ? (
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
                {!isMixedWave &&
                allWavesSeatCount !== undefined &&
                allWavesSeatCount > matrix.seats.length &&
                onSelectAllWaves ? (
                  <button
                    type="button"
                    className="syn-council-round-pill"
                    data-council-all-waves="true"
                    onClick={onSelectAllWaves}
                  >
                    {t("All waves ({count})", { count: allWavesSeatCount })}
                  </button>
                ) : null}
              </div>
            ) : null}

            {roundDelta !== null ? (
              <div
                className="syn-council-delta-pills"
                data-council-round-delta="true"
                data-resolved-deferred={roundDelta.resolvedDeferred ? "true" : undefined}
              >
                <span className="syn-council-delta-pill" data-delta-kind="resolved">
                  {t("{count} RESOLVED", { count: roundDelta.counts.resolved })}
                </span>
                <span className="syn-council-delta-pill" data-delta-kind="persistent">
                  {t("{count} PERSISTENT", { count: roundDelta.counts.persistent })}
                </span>
                <span className="syn-council-delta-pill" data-delta-kind="new">
                  {t("{count} NEW", { count: roundDelta.counts.newCount })}
                </span>
              </div>
            ) : null}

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

            {viewMode === "matrix" && uncollapsedSeats.length > SEAT_STRIP_CAP ? (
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

            {hideHeroHeader && blockerTargets.length > 0 ? (
              <button
                type="button"
                className="syn-council-next-blocker"
                data-council-next-blocker="true"
                data-council-focus="next"
                onClick={handleNextBlocker}
              >
                <span>{t("Next blocker")}</span>
                <span className="syn-council-next-blocker-pos">
                  {activeBlockerIndex >= 0
                    ? `${activeBlockerIndex + 1}/${blockerTargets.length}`
                    : String(blockerTargets.length)}
                </span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {roundDelta !== null && roundDelta.resolvedTopics.length > 0 ? (
        <div
          className="syn-council-resolved-bar"
          data-council-resolved-strip="true"
          role="group"
          aria-label={t("Resolved topics from previous round")}
        >
          <span className="syn-council-mono syn-council-resolved-label">
            {previousRoundNumber !== null
              ? t("Resolved since R{round}:", { round: previousRoundNumber })
              : t("Resolved:")}
          </span>
          {roundDelta.resolvedTopics.map((topic) => (
            <button
              key={`${topic.topicKey}:${topic.topicLabel}`}
              type="button"
              className="syn-council-resolved-chip"
              data-resolved-topic-key={topic.topicKey}
              onClick={() => onSelectResolvedTopic?.(topic.topicKey)}
            >
              {topic.topicLabel}
            </button>
          ))}
        </div>
      ) : null}

      <CouncilOverviewBar
        marks={overviewMarks}
        blockers={blockerJumpItems}
        failedCount={failedCount}
        approvalCount={approvalCount}
        activeBlockerIndex={activeBlockerIndex}
        onNextBlocker={handleNextBlocker}
        onSelectBlocker={handleSelectBlockerByKey}
        showNextBlocker={false}
        hideMarks={true}
      />

      <CouncilChangeNotices notices={combinedNotices} onDismiss={handleDismissNotices} />

      {workingSetCollisions && workingSetCollisions.length > 0 ? (
        <div
          className="syn-council-overlaps"
          data-compare-working-set-collisions="true"
          aria-label={t("Working-set overlaps")}
        >
          <span className="syn-council-overlaps-label syn-council-mono">
            <AlertTriangle size={12} aria-hidden="true" />
            {t("Shared edits:")}
          </span>
          {workingSetCollisions.map((collision) => (
            <span
              key={collision.path}
              className="syn-council-overlap-chip"
              data-compare-collision-path={collision.path}
            >
              {collision.path} · {collision.seatTitles.join(", ")}
            </span>
          ))}
        </div>
      ) : null}

      <div
        className="syn-council-body"
        ref={bodyRef}
        onScroll={(event) =>
          patchCouncilScopeMemory(effectiveScopeKey, {
            bodyScrollTop: event.currentTarget.scrollTop,
          })
        }
      >
        {viewMode === "observatory" ? (
          <CouncilObservatory
            matrix={matrix}
            visibleSeats={visibleSeats}
            inputsByKey={inputsByKey}
            activeTopicKey={selectedRow?.topicKey ?? null}
            activeSeatKey={activeSeatKey}
            signalFilter={signalFilter}
            deskOpen={observatoryDeskOpen}
            waveRoundByWaveId={waveRoundByWaveId}
            isMixedWave={isMixedWave}
            roundDelta={roundDelta}
            currentRoundNumber={currentRoundNumber}
            previousRoundNumber={previousRoundNumber}
            deskScrollRef={(el) => {
              evidenceScrollElRef.current = el;
            }}
            cardRefs={evidenceCardRefs}
            onDeskScroll={(scrollTop) =>
              patchCouncilScopeMemory(effectiveScopeKey, { evidenceScrollTop: scrollTop })
            }
            onDeskOpenChange={setObservatoryDeskOpen}
            onShowAllSignals={() => setSignalFilter("all")}
            onSelectCoordinate={selectCoordinate}
            onInspectSeat={onInspectSeat}
            onOpenRawReport={onOpenRawReport}
            onCompareTopicInRaw={onCompareTopicInRaw}
          />
        ) : (
          <div className="syn-council-matrix-layout">
            <CompactFindingsMatrix
              matrix={matrix}
              visibleSeats={visibleSeats}
              inputsByKey={inputsByKey}
              selectedTopicKey={selectedRow?.topicKey ?? null}
              selectedSeatKey={activeSeatKey}
              expandedTopicKey={matrixExpandedTopicKey}
              signalFilter={signalFilter}
              loneBlockerSet={loneBlockerSet}
              badgeBySeatKey={badgeBySeatKey}
              roundDelta={roundDelta}
              currentRoundNumber={currentRoundNumber}
              previousRoundNumber={previousRoundNumber}
              scrollRef={(el) => {
                matrixScrollElRef.current = el;
              }}
              cardRefs={evidenceCardRefs}
              onScroll={(scrollTop) =>
                patchCouncilScopeMemory(effectiveScopeKey, {
                  matrixScrollTop: scrollTop,
                  matrixScrollLeft: matrixScrollElRef.current?.scrollLeft,
                })
              }
              onToggleExpandTopic={setMatrixExpandedTopicKey}
              onShowAllSignals={() => setSignalFilter("all")}
              onSelectCoordinate={selectCoordinate}
              onInspectSeat={onInspectSeat}
              onOpenRawReport={onOpenRawReport}
              onCompareTopicInRaw={onCompareTopicInRaw}
            />
          </div>
        )}
      </div>
    </section>
  );
}

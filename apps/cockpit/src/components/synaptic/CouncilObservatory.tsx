import { ArrowUpRight, ChevronDown, ChevronRight, Columns2, Eye } from "lucide-react";
import { useEffect, useMemo, useState, type MutableRefObject } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import { isUnclaimedEscape } from "../../state/escapeLayers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  isHighCriticalitySeverity,
  type CouncilCellSeverity,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
} from "../../state/councilMatrix.ts";
import type { CouncilSignalFilter } from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import { truncatePreview } from "../../state/valueHelpers.ts";
import {
  CouncilReadingDesk,
  SeverityPill,
  formatCouncilSeatShortBadge,
  resolveDistinctEvidenceExcerpt,
} from "./CouncilReadingDesk.tsx";

export interface CouncilObservatoryProps {
  readonly matrix: CouncilMatrixData;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly activeTopicKey: string | null;
  readonly activeSeatKey: string | null;
  readonly signalFilter: CouncilSignalFilter;
  readonly deskOpen: boolean;
  readonly waveRoundByWaveId?: ReadonlyMap<string, number> | undefined;
  readonly isMixedWave?: boolean | undefined;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly deskScrollRef?: ((el: HTMLDivElement | null) => void) | undefined;
  readonly cardRefs?: MutableRefObject<Map<string, HTMLElement>> | undefined;
  readonly onDeskOpenChange: (open: boolean) => void;
  readonly onShowAllSignals: () => void;
  readonly onSelectCoordinate: (coord: {
    readonly seatKey: string | null;
    readonly topicKey: string | null;
  }) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
}

const COMPACT_TRACK_SEAT_CAP = 8;

function seatVerdictTone(
  seat: CouncilMatrixSeat,
): "approve" | "changes" | "block" | "failed" | "pending" | "neutral" {
  if (seat.reportState === "pending" || seat.exceptionKind === "approval") return "pending";
  if (seat.reportState === "failed" || seat.exceptionKind === "failed") return "failed";
  if (seat.reportState === "missing") return "pending";
  switch (seat.verdict.kind) {
    case "approve":
      return "approve";
    case "block":
      return "block";
    case "changes":
    case "warning":
      return "changes";
    case "neutral":
      return "neutral";
  }
}

function seatVerdictGlyph(tone: ReturnType<typeof seatVerdictTone>): string {
  switch (tone) {
    case "approve":
      return "\u2713";
    case "block":
      return "\u2715";
    case "failed":
      return "!";
    case "changes":
      return "\u25B3";
    case "pending":
      return "\u25CB";
    case "neutral":
      return "\u2022";
  }
}

function pickBestSeatForRow(
  seats: ReadonlyArray<CouncilMatrixSeat>,
  row: CouncilMatrixTopicRow,
  loneBlockerSet: ReadonlySet<string>,
): string | null {
  if (row.uniqueEscalationSeatKey !== null) return row.uniqueEscalationSeatKey;
  if (row.highestSeverity === "blocker") {
    const lone = seats.find((seat) => {
      if (!loneBlockerSet.has(seat.key)) return false;
      const cell = row.cellsBySeatKey[seat.key];
      return cell?.severity === "blocker" && cell.stance === "raised";
    });
    if (lone) return lone.key;
  }
  let bestSeat: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const seat of seats) {
    const cell = row.cellsBySeatKey[seat.key];
    if (!cell || cell.stance === "silent") continue;
    const rank = councilSeverityRank(cell.severity);
    if (rank < bestRank) {
      bestRank = rank;
      bestSeat = seat.key;
    }
  }
  return bestSeat ?? seats[0]?.key ?? null;
}

function formatShortSeatName(seat: CouncilMatrixSeat, badge: string): string {
  const cleaned = seat.title
    .replace(/^Seat\s+\d+\s*[-:·]?\s*/iu, "")
    .replace(/\s+[-·—–]\s+.+$/u, "")
    .trim();
  const short = truncatePreview(cleaned || seat.title, 18) ?? seat.title;
  return `${badge} ${short}`;
}

function severityBadgeGlyph(severity: CouncilCellSeverity): string {
  switch (severity) {
    case "blocker":
      return "\u25B2";
    case "major":
    case "risk":
      return "\u25C6";
    case "minor":
    case "note":
      return "\u2022";
    case "pass":
      return "\u2713";
    case "na":
      return "\u25CB";
  }
}

function loneSpotlightBadgeLabel(
  row: CouncilMatrixTopicRow,
  escalatorBadge: string | null,
  t: Translator,
): string {
  if (row.uniqueEscalationSeatKey !== null && escalatorBadge !== null) {
    return row.highestSeverity === "blocker"
      ? t("ONLY {seat} BLOCKS", { seat: escalatorBadge })
      : t("ONLY {seat} MAJOR", { seat: escalatorBadge });
  }
  switch (row.highestSeverity) {
    case "blocker":
      return t("LONE BLOCKER");
    case "major":
      return t("LONE MAJOR");
    case "risk":
      return t("LONE RISK");
    default:
      return formatCouncilSeverityLabel(row.highestSeverity, t);
  }
}

function SeatCoverageTrack({
  row,
  seats,
  t,
}: {
  readonly row: CouncilMatrixTopicRow;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly t: Translator;
}) {
  const denominator = Math.max(1, row.activeSeatCount || seats.length);
  const ratio = `${row.raisedCount}/${denominator}`;

  if (seats.length > COMPACT_TRACK_SEAT_CAP) {
    const pct = Math.min(100, Math.round((row.raisedCount / denominator) * 100));
    return (
      <span
        className="syn-obs-coverage"
        title={t("{raised} of {total} seats raised · {silent} silent (SILENT ≠ PASS)", {
          raised: row.raisedCount,
          total: denominator,
          silent: row.silentCount,
        })}
      >
        <span className="syn-obs-coverage-ratio">{ratio}</span>
        <span className="syn-obs-coverage-bar" aria-hidden="true">
          <span
            className="syn-obs-coverage-fill"
            data-severity={row.highestSeverity}
            style={{ width: `${pct}%` }}
          />
        </span>
      </span>
    );
  }

  return (
    <span
      className="syn-obs-coverage"
      title={t("{raised} of {total} seats raised · {silent} silent (SILENT ≠ PASS)", {
        raised: row.raisedCount,
        total: denominator,
        silent: row.silentCount,
      })}
    >
      <span className="syn-obs-coverage-ratio">{ratio}</span>
      <span className="syn-obs-pips" aria-hidden="true">
        {seats.map((seat) => {
          const cell = row.cellsBySeatKey[seat.key];
          const stance = cell?.stance ?? "silent";
          const severity = cell?.severity ?? "na";
          return (
            <span
              key={seat.key}
              className="syn-obs-pip"
              data-stance={stance}
              data-severity={severity}
            />
          );
        })}
      </span>
    </span>
  );
}

export function CouncilObservatory({
  matrix,
  visibleSeats,
  inputsByKey,
  activeTopicKey,
  activeSeatKey,
  signalFilter,
  deskOpen,
  waveRoundByWaveId,
  isMixedWave = false,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  deskScrollRef,
  cardRefs,
  onDeskOpenChange,
  onShowAllSignals,
  onSelectCoordinate,
  onInspectSeat,
  onOpenRawReport,
  onCompareTopicInRaw,
}: CouncilObservatoryProps) {
  const t = useT("council");
  const [filterSeatKey, setFilterSeatKey] = useState<string | null>(null);
  const [tailExpanded, setTailExpanded] = useState(false);

  const loneBlockerSet = useMemo(
    () => new Set(matrix.roundSummary.loneBlockerSeatKeys),
    [matrix.roundSummary.loneBlockerSeatKeys],
  );

  // Close the on-demand Reading Desk drawer on Escape before CouncilCompare closes.
  useEffect(() => {
    if (!deskOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isUnclaimedEscape(event) || useCockpitStore.getState().navOverlayOpen) return;
      event.preventDefault();
      onDeskOpenChange(false);
    };
    globalThis.window?.addEventListener("keydown", onKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", onKeyDown, true);
    };
  }, [deskOpen, onDeskOpenChange]);

  const effectiveFilterSeatKey =
    filterSeatKey !== null && visibleSeats.some((seat) => seat.key === filterSeatKey)
      ? filterSeatKey
      : null;

  const badgeBySeatKey = useMemo(() => {
    const map = new Map<string, string>();
    matrix.seats.forEach((seat, index) => {
      map.set(seat.key, formatCouncilSeatShortBadge(seat, index, waveRoundByWaveId, isMixedWave));
    });
    return map;
  }, [isMixedWave, matrix.seats, waveRoundByWaveId]);

  const substantiveRows = useMemo(
    () => matrix.rows.filter((row) => row.topicKey !== "bucket:summary"),
    [matrix.rows],
  );

  const { convergingRows, loneHighRows, lowSignalRows } = useMemo(() => {
    const converging: CouncilMatrixTopicRow[] = [];
    const loneHigh: CouncilMatrixTopicRow[] = [];
    const lowSignal: CouncilMatrixTopicRow[] = [];

    for (const row of substantiveRows) {
      if (effectiveFilterSeatKey !== null) {
        const cell = row.cellsBySeatKey[effectiveFilterSeatKey];
        if (!cell || cell.stance === "silent") continue;
      }

      if (row.signalKind === "converging") {
        converging.push(row);
        // Dual placement: a converging finding with a single high-severity escalator also appears in Lone High-Criticality.
        if (row.uniqueEscalationSeatKey !== null) {
          loneHigh.push(row);
        }
      } else if (row.signalKind === "lone_high") {
        loneHigh.push(row);
      } else {
        lowSignal.push(row);
      }
    }

    converging.sort(
      (left, right) =>
        councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity) ||
        right.raisedCount - left.raisedCount,
    );
    loneHigh.sort(
      (left, right) =>
        councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity) ||
        Number(right.uniqueEscalationSeatKey === null) -
          Number(left.uniqueEscalationSeatKey === null),
    );
    lowSignal.sort(
      (left, right) =>
        councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity) ||
        right.raisedCount - left.raisedCount,
    );

    return {
      convergingRows: converging,
      loneHighRows: loneHigh,
      lowSignalRows: lowSignal,
    };
  }, [effectiveFilterSeatKey, substantiveRows]);

  const selectedRow = useMemo(
    () =>
      (activeTopicKey === null
        ? undefined
        : matrix.rows.find((row) => row.topicKey === activeTopicKey)) ??
      convergingRows[0] ??
      loneHighRows[0] ??
      matrix.rows[0] ??
      null,
    [activeTopicKey, convergingRows, loneHighRows, matrix.rows],
  );

  const openCard = (row: CouncilMatrixTopicRow, preferredSeatKey?: string | null) => {
    const seatKey = preferredSeatKey ?? pickBestSeatForRow(matrix.seats, row, loneBlockerSet);
    onSelectCoordinate({ topicKey: row.topicKey, seatKey });
    onDeskOpenChange(true);
  };

  const renderLeadTakeaway = (row: CouncilMatrixTopicRow, preferredSeatKey?: string | null) => {
    const bestSeatKey = preferredSeatKey ?? pickBestSeatForRow(matrix.seats, row, loneBlockerSet);
    if (bestSeatKey === null) return null;
    const cell = row.cellsBySeatKey[bestSeatKey];
    if (!cell || cell.stance === "silent") return null;
    const cellLabel = formatCouncilCellLabel(cell, row.topicKey, t);
    const { showLabel, bodyText } = resolveDistinctEvidenceExcerpt(cellLabel, cell.excerpt);
    const raw = bodyText ?? (showLabel ? cellLabel : "");
    if (raw.length === 0 || raw.toLowerCase() === row.topicLabel.toLowerCase()) return null;
    return raw;
  };

  const renderProvenance = (row: CouncilMatrixTopicRow): string | null => {
    const parts: string[] = [];
    if (row.sectionLabel && row.sectionLabel.toLowerCase() !== row.topicLabel.toLowerCase()) {
      parts.push(t("from {section}", { section: row.sectionLabel }));
    }
    if (row.fileAnchor) {
      parts.push(row.fileAnchor);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const showTailCards = signalFilter === "all" || tailExpanded;
  const hasAnySignalCards = convergingRows.length > 0 || loneHighRows.length > 0;

  return (
    <div
      className={`syn-council-obs-layout${deskOpen ? " syn-council-obs-with-desk" : ""}`}
      data-council-observatory="true"
      data-observatory-board="true"
      data-desk-open={deskOpen ? "true" : "false"}
    >
      <section
        aria-label={t("Signal observatory")}
        className="syn-council-panel syn-obs-board-stage syn-surface"
      >
        {visibleSeats.length > 0 ? (
          <div
            className="syn-obs-seat-bar"
            role="group"
            aria-label={t("Filter signals by seat")}
            data-observatory-seat-filter="true"
          >
            <button
              type="button"
              className="syn-obs-seat-chip"
              aria-pressed={effectiveFilterSeatKey === null}
              onClick={() => setFilterSeatKey(null)}
            >
              {t("All seats")}
            </button>
            {visibleSeats.map((seat) => {
              const badge = badgeBySeatKey.get(seat.key) ?? "S";
              const tone = seatVerdictTone(seat);
              const isActive = effectiveFilterSeatKey === seat.key;
              const isLone = loneBlockerSet.has(seat.key);
              return (
                <button
                  key={seat.key}
                  type="button"
                  className="syn-obs-seat-chip"
                  style={seatColorStyle(seat.providerColorVar)}
                  aria-pressed={isActive}
                  data-observatory-seat-chip={seat.key}
                  data-pod-tone={tone}
                  data-lone-blocker={isLone ? "true" : undefined}
                  title={seat.title}
                  onClick={() => setFilterSeatKey(isActive ? null : seat.key)}
                >
                  <span className="syn-council-dot" aria-hidden="true" />
                  <span className="syn-obs-seat-chip-label">
                    {formatShortSeatName(seat, badge)}
                  </span>
                  <span className="syn-obs-seat-chip-glyph" data-pod-tone={tone} aria-hidden="true">
                    {seatVerdictGlyph(tone)}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="syn-obs-board-scroll">
          {substantiveRows.length === 0 ? (
            <div className="syn-council-desk-section">
              <p className="syn-council-empty">{t("No findings to align yet.")}</p>
              {visibleSeats.length > 0 ? (
                <ul className="syn-council-silent-list">
                  {visibleSeats.map((seat) => {
                    const input = inputsByKey.get(seat.key);
                    const badge = badgeBySeatKey.get(seat.key) ?? "S";
                    return (
                      <li
                        key={seat.key}
                        className="syn-council-silent-row"
                        style={seatColorStyle(seat.providerColorVar)}
                      >
                        <span className="syn-council-dot" aria-hidden="true" />
                        <span className="syn-council-seat-num">{badge}</span>
                        <span className="syn-council-silent-title">{seat.title}</span>
                        {input ? (
                          <button
                            type="button"
                            className="syn-council-link-btn"
                            data-report-seat={seat.subagentId}
                            aria-label={t("Inspect {title}", { title: seat.title })}
                            onClick={() => {
                              onSelectCoordinate({ seatKey: seat.key, topicKey: null });
                              onInspectSeat(input.agent);
                            }}
                          >
                            <Eye size={13} aria-hidden="true" />
                            {t("Inspect seat")}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : !hasAnySignalCards && lowSignalRows.length === 0 ? (
            <p className="syn-council-empty">{t("No findings raised by the selected seat.")}</p>
          ) : (
            <>
              <div
                className={`syn-obs-zones${loneHighRows.length === 0 ? " syn-obs-zones-no-lone" : ""}`}
              >
                {/* Left Zone: Converging Findings (2+ seats) */}
                <section
                  aria-label={t("Converging findings")}
                  className="syn-obs-lane"
                  data-observatory-lane="converging"
                >
                  <div className="syn-obs-lane-head syn-council-mono">
                    <span>{t("Converging findings · 2+ seats")}</span>
                    <span className="syn-council-desk-count">{convergingRows.length}</span>
                  </div>

                  {convergingRows.length === 0 ? (
                    <p className="syn-obs-lane-empty">
                      {t("No multi-seat converging findings yet.")}
                    </p>
                  ) : (
                    <div className="syn-obs-card-list">
                      {convergingRows.map((row) => {
                        const isSelected =
                          row.topicKey === (selectedRow?.topicKey ?? null) && deskOpen;
                        const displayTopic = formatCouncilTopicLabel(
                          row.topicKey,
                          row.topicLabel,
                          t,
                        );
                        const provenance = renderProvenance(row);
                        const takeaway = renderLeadTakeaway(row);
                        const delta = roundDelta?.statusByTopicKey[row.topicKey] ?? null;
                        const escalatorBadge =
                          row.uniqueEscalationSeatKey !== null
                            ? (badgeBySeatKey.get(row.uniqueEscalationSeatKey) ?? null)
                            : null;
                        const raisingSeats = matrix.seats
                          .filter((seat) => row.cellsBySeatKey[seat.key]?.stance === "raised")
                          .toSorted(
                            (left, right) =>
                              councilSeverityRank(row.cellsBySeatKey[left.key]!.severity) -
                              councilSeverityRank(row.cellsBySeatKey[right.key]!.severity),
                          );

                        return (
                          <article
                            key={row.topicKey}
                            className="syn-obs-card"
                            data-observatory-card={row.topicKey}
                            data-topic-key={row.topicKey}
                            data-severity={row.highestSeverity}
                            data-selected={isSelected ? "true" : "false"}
                            data-lone-blocker={
                              row.highestSeverity === "blocker" &&
                              row.uniqueEscalationSeatKey !== null
                                ? "true"
                                : undefined
                            }
                          >
                            <button
                              type="button"
                              className="syn-obs-card-btn"
                              aria-pressed={isSelected}
                              onClick={() => openCard(row)}
                            >
                              <div className="syn-obs-card-top">
                                <div className="syn-obs-card-badges">
                                  <SeverityPill severity={row.highestSeverity} />
                                  {row.hasSeveritySplit ? (
                                    <span className="syn-obs-meta-tag" data-tag-tone="split">
                                      {t("SPLIT")}
                                    </span>
                                  ) : null}
                                  {escalatorBadge !== null ? (
                                    <span className="syn-obs-meta-tag" data-tag-tone="escalation">
                                      {row.highestSeverity === "blocker"
                                        ? t("ONLY {seat} BLOCKS", { seat: escalatorBadge })
                                        : t("ONLY {seat} MAJOR", { seat: escalatorBadge })}
                                    </span>
                                  ) : null}
                                  {delta !== null ? (
                                    <span
                                      className="syn-council-delta-badge"
                                      data-topic-delta={delta}
                                    >
                                      {delta === "new" ? t("NEW") : t("PERSISTENT")}
                                    </span>
                                  ) : null}
                                </div>
                                <SeatCoverageTrack row={row} seats={visibleSeats} t={t} />
                              </div>

                              <h3 className="syn-obs-card-title">{displayTopic}</h3>
                              {takeaway !== null ? (
                                <p className="syn-obs-card-summary">{takeaway}</p>
                              ) : null}
                              {provenance !== null ? (
                                <p className="syn-obs-card-provenance">{provenance}</p>
                              ) : null}

                              <div className="syn-obs-card-foot">
                                <span className="syn-obs-raiser-chips">
                                  {raisingSeats.slice(0, 5).map((seat) => {
                                    const badge = badgeBySeatKey.get(seat.key) ?? "S";
                                    const cell = row.cellsBySeatKey[seat.key]!;
                                    return (
                                      <span
                                        key={seat.key}
                                        className="syn-obs-raiser-chip"
                                        style={seatColorStyle(seat.providerColorVar)}
                                        data-severity={cell.severity}
                                      >
                                        <span className="syn-council-dot" aria-hidden="true" />
                                        <span>{formatShortSeatName(seat, badge)}</span>
                                        <span aria-hidden="true">
                                          {severityBadgeGlyph(cell.severity)}
                                        </span>
                                      </span>
                                    );
                                  })}
                                  {raisingSeats.length > 5 ? (
                                    <span className="syn-obs-raiser-more">
                                      +{raisingSeats.length - 5}
                                    </span>
                                  ) : null}
                                </span>
                                <span className="syn-obs-card-cue">
                                  {t("Inspect {count} seats", { count: raisingSeats.length })}
                                </span>
                              </div>
                            </button>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Right Zone: Lone High-Criticality & Single-Voice Escalations */}
                <section
                  aria-label={t("Lone high-criticality findings")}
                  className="syn-obs-lane syn-obs-lane-lone"
                  data-observatory-lane="lone"
                >
                  <div className="syn-obs-lane-head syn-council-mono">
                    <span>{t("Lone high-criticality · 1 seat ≥ major/risk")}</span>
                    <span className="syn-council-desk-count">{loneHighRows.length}</span>
                  </div>

                  {loneHighRows.length === 0 ? (
                    <p className="syn-obs-lane-empty">
                      {t("No lone blockers, majors, or risks raised.")}
                    </p>
                  ) : (
                    <div className="syn-obs-card-list">
                      {loneHighRows.map((row) => {
                        const targetSeatKey =
                          row.uniqueEscalationSeatKey ??
                          pickBestSeatForRow(matrix.seats, row, loneBlockerSet);
                        const targetSeat =
                          targetSeatKey === null
                            ? null
                            : (matrix.seats.find((seat) => seat.key === targetSeatKey) ?? null);
                        const targetBadge =
                          targetSeat !== null ? (badgeBySeatKey.get(targetSeat.key) ?? "S") : null;
                        const isSelected =
                          row.topicKey === (selectedRow?.topicKey ?? null) && deskOpen;
                        const displayTopic = formatCouncilTopicLabel(
                          row.topicKey,
                          row.topicLabel,
                          t,
                        );
                        const takeaway = renderLeadTakeaway(row, targetSeatKey);
                        const provenance = renderProvenance(row);
                        const delta = roundDelta?.statusByTopicKey[row.topicKey] ?? null;
                        const targetInput =
                          targetSeat !== null ? inputsByKey.get(targetSeat.key) : undefined;
                        const isBlocker = row.highestSeverity === "blocker";
                        const isEscalation = row.uniqueEscalationSeatKey !== null;

                        return (
                          <article
                            key={`lone:${row.topicKey}`}
                            className="syn-obs-card syn-obs-card-lone"
                            data-observatory-lone-card={row.topicKey}
                            data-topic-key={row.topicKey}
                            data-severity={row.highestSeverity}
                            data-selected={isSelected ? "true" : "false"}
                            data-lone-blocker={isBlocker ? "true" : undefined}
                            data-escalation-dissent={isEscalation ? "true" : undefined}
                          >
                            <div
                              role="button"
                              tabIndex={0}
                              className="syn-obs-card-btn"
                              aria-pressed={isSelected}
                              onClick={() => openCard(row, targetSeatKey)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                  event.preventDefault();
                                  openCard(row, targetSeatKey);
                                }
                              }}
                            >
                              <div className="syn-obs-card-top">
                                <div className="syn-obs-card-badges">
                                  <span
                                    className="syn-obs-lone-pill"
                                    data-severity={row.highestSeverity}
                                  >
                                    <span aria-hidden="true">
                                      {severityBadgeGlyph(row.highestSeverity)}
                                    </span>
                                    {loneSpotlightBadgeLabel(row, targetBadge, t)}
                                  </span>
                                  {delta !== null ? (
                                    <span
                                      className="syn-council-delta-badge"
                                      data-topic-delta={delta}
                                    >
                                      {delta === "new" ? t("NEW") : t("PERSISTENT")}
                                    </span>
                                  ) : null}
                                </div>
                                <SeatCoverageTrack row={row} seats={visibleSeats} t={t} />
                              </div>

                              <h3 className="syn-obs-card-title">{displayTopic}</h3>

                              {targetSeat !== null ? (
                                <div
                                  className="syn-obs-lone-meta"
                                  style={seatColorStyle(targetSeat.providerColorVar)}
                                >
                                  <span className="syn-council-dot" aria-hidden="true" />
                                  <span className="syn-obs-lone-seat">
                                    {formatShortSeatName(targetSeat, targetBadge ?? "S")}
                                  </span>
                                  <span className="syn-obs-lone-honesty">
                                    {isEscalation
                                      ? t("{raised} raised · {silent} silent (SILENT ≠ PASS)", {
                                          raised: row.raisedCount,
                                          silent: row.silentCount,
                                        })
                                      : row.explicitPassCount > 0
                                        ? t("1 raised · {pass} explicit pass · {silent} silent", {
                                            pass: row.explicitPassCount,
                                            silent: row.silentCount,
                                          })
                                        : t("1 raised · {silent} silent (SILENT ≠ PASS)", {
                                            silent: row.silentCount,
                                          })}
                                  </span>
                                </div>
                              ) : null}

                              {takeaway !== null ? (
                                <blockquote className="syn-obs-lone-quote">{takeaway}</blockquote>
                              ) : null}
                              {provenance !== null ? (
                                <p className="syn-obs-card-provenance">{provenance}</p>
                              ) : null}
                            </div>

                            <div className="syn-obs-lone-actions">
                              {targetSeat && targetInput ? (
                                <button
                                  type="button"
                                  className="syn-council-link-btn"
                                  title={t("Inspect {title}", { title: targetSeat.title })}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    onSelectCoordinate({
                                      seatKey: targetSeat.key,
                                      topicKey: row.topicKey,
                                    });
                                    onInspectSeat(targetInput.agent);
                                  }}
                                >
                                  <Eye size={13} aria-hidden="true" />
                                  {t("Inspect seat")}
                                </button>
                              ) : null}
                              {targetSeat && onOpenRawReport ? (
                                <button
                                  type="button"
                                  className="syn-council-link-btn"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    onSelectCoordinate({
                                      seatKey: targetSeat.key,
                                      topicKey: row.topicKey,
                                    });
                                    onOpenRawReport(targetSeat, row.topicKey);
                                  }}
                                >
                                  <Columns2 size={13} aria-hidden="true" />
                                  {t("Open in Raw Columns")}
                                  <ArrowUpRight size={12} aria-hidden="true" />
                                </button>
                              ) : null}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>

              {lowSignalRows.length > 0 ? (
                <section
                  className="syn-obs-tail"
                  aria-label={t("Low-signal findings")}
                  data-observatory-tail="true"
                >
                  <div className="syn-obs-tail-bar">
                    <button
                      type="button"
                      className="syn-obs-tail-toggle"
                      aria-expanded={showTailCards}
                      onClick={() => {
                        if (signalFilter === "all") {
                          setTailExpanded((prev) => !prev);
                        } else {
                          setTailExpanded((prev) => !prev);
                        }
                      }}
                    >
                      {showTailCards ? (
                        <ChevronDown size={13} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={13} aria-hidden="true" />
                      )}
                      <span>
                        {lowSignalRows.length === 1
                          ? t("1 low-signal single-seat note collapsed")
                          : t("{count} low-signal single-seat notes collapsed", {
                              count: lowSignalRows.length,
                            })}
                      </span>
                    </button>
                    {signalFilter === "signal" ? (
                      <button
                        type="button"
                        className="syn-council-link-btn"
                        onClick={onShowAllSignals}
                      >
                        {t("Show all")}
                      </button>
                    ) : null}
                  </div>
                  {showTailCards ? (
                    <ul className="syn-obs-tail-list">
                      {lowSignalRows.map((row) => {
                        const displayTopic = formatCouncilTopicLabel(
                          row.topicKey,
                          row.topicLabel,
                          t,
                        );
                        const isSelected =
                          row.topicKey === (selectedRow?.topicKey ?? null) && deskOpen;
                        const bestSeatKey = pickBestSeatForRow(matrix.seats, row, loneBlockerSet);
                        const bestBadge =
                          bestSeatKey !== null ? (badgeBySeatKey.get(bestSeatKey) ?? null) : null;
                        return (
                          <li key={row.topicKey}>
                            <button
                              type="button"
                              className="syn-obs-tail-row"
                              aria-pressed={isSelected}
                              data-observatory-card={row.topicKey}
                              data-topic-key={row.topicKey}
                              data-severity={row.highestSeverity}
                              onClick={() => openCard(row, bestSeatKey)}
                            >
                              <SeverityPill severity={row.highestSeverity} />
                              <span className="syn-obs-tail-title">{displayTopic}</span>
                              {bestBadge !== null ? (
                                <span className="syn-council-seat-num">{bestBadge}</span>
                              ) : null}
                              {isHighCriticalitySeverity(row.highestSeverity) ? null : (
                                <span className="syn-obs-tail-ratio">
                                  {row.raisedCount}/{Math.max(1, row.activeSeatCount)}
                                </span>
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      </section>

      {deskOpen ? (
        <CouncilReadingDesk
          row={selectedRow}
          seats={matrix.seats}
          inputsByKey={inputsByKey}
          focusedSeatKey={activeSeatKey}
          loneBlockerSeatKeys={loneBlockerSet}
          waveRoundByWaveId={waveRoundByWaveId}
          isMixedWave={isMixedWave}
          roundDelta={roundDelta}
          currentRoundNumber={currentRoundNumber}
          previousRoundNumber={previousRoundNumber}
          scrollRef={deskScrollRef}
          cardRefs={cardRefs}
          onSelectSeat={(seat) =>
            onSelectCoordinate({
              seatKey: seat.key,
              topicKey: selectedRow?.topicKey ?? activeTopicKey,
            })
          }
          onInspectSeat={onInspectSeat}
          onOpenRawReport={onOpenRawReport}
          onCompareTopicInRaw={onCompareTopicInRaw}
          onClose={() => onDeskOpenChange(false)}
        />
      ) : null}
    </div>
  );
}

import { useMemo, type KeyboardEvent, type MutableRefObject } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import {
  councilSeverityRank,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  selectCappedCouncilSeatKeys,
  type CouncilCellSeverity,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
  type CouncilRoundOutcome,
} from "../../state/councilMatrix.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { truncatePreview } from "../../state/valueHelpers.ts";
import { CouncilReadingDesk } from "./CouncilReadingDesk.tsx";

export interface CouncilObservatoryProps {
  readonly matrix: CouncilMatrixData;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly activeTopicKey: string | null;
  readonly activeSeatKey: string | null;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly deskScrollRef?: ((el: HTMLDivElement | null) => void) | undefined;
  readonly cardRefs?: MutableRefObject<Map<string, HTMLElement>> | undefined;
  readonly onDeskScroll?: ((scrollTop: number) => void) | undefined;
  readonly onSelectCoordinate: (coord: {
    readonly seatKey: string | null;
    readonly topicKey: string | null;
  }) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
}

const VIEW_W = 820;
const VIEW_H = 500;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
const POD_RX = 318;
const POD_RY = 194;
const CLUSTER_RX = 184;
const CLUSTER_RY = 112;
const RING_R = 56;
const OBSERVATORY_POD_CAP = 16;
const OBSERVATORY_CLUSTER_CAP = 8;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function outcomeLabel(outcome: CouncilRoundOutcome, t: Translator): string {
  switch (outcome) {
    case "hold":
      return t("HOLD");
    case "changes":
      return t("CHANGES");
    case "caution":
      return t("CAUTION");
    case "approve":
      return t("APPROVE");
    case "pending":
      return t("PENDING");
    case "mixed":
      return t("MIXED");
  }
}

function podShortBadge(seat: CouncilMatrixSeat, index: number): string {
  return seat.seatIndex !== null ? `S${seat.seatIndex}` : `S${index + 1}`;
}

function podVerdictTone(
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

function clusterTone(severity: CouncilCellSeverity): string {
  switch (severity) {
    case "blocker":
      return "blocker";
    case "major":
    case "risk":
      return "major";
    case "minor":
    case "note":
      return "minor";
    case "pass":
      return "pass";
    case "na":
      return "na";
  }
}

function buildRingSegmentPath(
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
): string {
  const sweep = endAngle - startAngle;
  if (sweep >= Math.PI * 1.999) {
    const mid = startAngle + Math.PI;
    const x1 = round2(cx + radius * Math.cos(startAngle));
    const y1 = round2(cy + radius * Math.sin(startAngle));
    const x2 = round2(cx + radius * Math.cos(mid));
    const y2 = round2(cy + radius * Math.sin(mid));
    return `M ${x1} ${y1} A ${radius} ${radius} 0 1 1 ${x2} ${y2} A ${radius} ${radius} 0 1 1 ${x1} ${y1}`;
  }
  const x1 = round2(cx + radius * Math.cos(startAngle));
  const y1 = round2(cy + radius * Math.sin(startAngle));
  const x2 = round2(cx + radius * Math.cos(endAngle));
  const y2 = round2(cy + radius * Math.sin(endAngle));
  const largeArc = sweep > Math.PI ? 1 : 0;
  return `M ${x1} ${y1} A ${radius} ${radius} 0 ${largeArc} 1 ${x2} ${y2}`;
}

function handleSvgButtonKeyDown(event: KeyboardEvent<SVGGElement>, onActivate: () => void): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate();
  }
}

function pickBestTopicForSeat(
  matrix: CouncilMatrixData,
  seatKey: string,
  fallbackTopicKey: string | null,
): string | null {
  let bestKey: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const row of matrix.rows) {
    const cell = row.cellsBySeatKey[seatKey];
    if (!cell || cell.stance === "silent") continue;
    const rank = councilSeverityRank(cell.severity);
    if (rank < bestRank) {
      bestRank = rank;
      bestKey = row.topicKey;
    }
  }
  return bestKey ?? fallbackTopicKey ?? matrix.rows[0]?.topicKey ?? null;
}

function pickBestSeatForTopic(
  matrix: CouncilMatrixData,
  row: CouncilMatrixTopicRow,
  loneBlockerSet: ReadonlySet<string>,
): string | null {
  if (row.highestSeverity === "blocker") {
    const lone = matrix.seats.find((seat) => {
      if (!loneBlockerSet.has(seat.key)) return false;
      const cell = row.cellsBySeatKey[seat.key];
      return cell?.severity === "blocker" && cell.stance === "raised";
    });
    if (lone) return lone.key;
  }
  let bestSeat: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const seat of matrix.seats) {
    const cell = row.cellsBySeatKey[seat.key];
    if (!cell || cell.stance === "silent") continue;
    const rank = councilSeverityRank(cell.severity);
    if (rank < bestRank) {
      bestRank = rank;
      bestSeat = seat.key;
    }
  }
  return bestSeat ?? matrix.seats[0]?.key ?? null;
}

export function CouncilObservatory({
  matrix,
  inputsByKey,
  activeTopicKey,
  activeSeatKey,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  deskScrollRef,
  cardRefs,
  onDeskScroll,
  onSelectCoordinate,
  onInspectSeat,
  onOpenRawReport,
}: CouncilObservatoryProps) {
  const t = useT("council");
  const loneBlockerSet = useMemo(
    () => new Set(matrix.roundSummary.loneBlockerSeatKeys),
    [matrix.roundSummary.loneBlockerSeatKeys],
  );

  const selectedRow = useMemo(
    () =>
      (activeTopicKey === null
        ? undefined
        : matrix.rows.find((row) => row.topicKey === activeTopicKey)) ??
      matrix.rows[0] ??
      null,
    [activeTopicKey, matrix.rows],
  );

  const plottedSeats = useMemo(() => {
    const cappedKeys = new Set(
      selectCappedCouncilSeatKeys(matrix.seats, OBSERVATORY_POD_CAP, activeSeatKey, []),
    );
    return matrix.seats.filter((seat) => cappedKeys.has(seat.key));
  }, [activeSeatKey, matrix.seats]);

  const hiddenSeatsCount = Math.max(0, matrix.seats.length - plottedSeats.length);

  const plottedRows = useMemo(() => {
    const nonSummary = matrix.rows.filter((row) => row.topicKey !== "bucket:summary");
    const source = nonSummary.length > 0 ? nonSummary : matrix.rows;
    const base = source.slice(0, OBSERVATORY_CLUSTER_CAP);
    if (
      selectedRow !== null &&
      !base.some((row) => row.topicKey === selectedRow.topicKey) &&
      base.length > 0
    ) {
      return [...base.slice(0, OBSERVATORY_CLUSTER_CAP - 1), selectedRow];
    }
    return base;
  }, [matrix.rows, selectedRow]);

  const podLayout = useMemo(() => {
    const count = plottedSeats.length;
    const podW = count > 10 ? 102 : 118;
    const podH = count > 10 ? 30 : 34;
    const startAngle = -Math.PI * 0.72;
    return plottedSeats.map((seat, index) => {
      const angle = count === 0 ? 0 : startAngle + (index * Math.PI * 2) / count;
      const x = round2(CX + POD_RX * Math.cos(angle));
      const y = round2(CY + POD_RY * Math.sin(angle));
      return {
        seat,
        index,
        x,
        y,
        w: podW,
        h: podH,
        tone: podVerdictTone(seat),
        badge: podShortBadge(seat, index),
      };
    });
  }, [plottedSeats]);

  const podBySeatKey = useMemo(
    () => new Map(podLayout.map((pod) => [pod.seat.key, pod])),
    [podLayout],
  );

  const readySeatKeys = useMemo(
    () => new Set(matrix.seats.filter((seat) => seat.reportState === "ready").map((s) => s.key)),
    [matrix.seats],
  );

  const clusterLayout = useMemo(() => {
    const count = plottedRows.length;
    const startAngle = count === 4 ? -Math.PI * 0.75 : -Math.PI * 0.72;
    return plottedRows.map((row, index) => {
      const angle = count === 0 ? 0 : startAngle + (index * Math.PI * 2) / count;
      const x = round2(CX + CLUSTER_RX * Math.cos(angle));
      const y = round2(CY + CLUSTER_RY * Math.sin(angle));
      const isBlocker = row.highestSeverity === "blocker";
      const raisedBlockers = matrix.seats.filter((seat) => {
        if (!readySeatKeys.has(seat.key)) return false;
        const cell = row.cellsBySeatKey[seat.key];
        return cell?.severity === "blocker" && cell.stance === "raised";
      });
      const loneSeat =
        row.topicKey !== "bucket:summary" && readySeatKeys.size >= 2 && raisedBlockers.length === 1
          ? raisedBlockers[0]!
          : null;
      const w = loneSeat !== null ? 148 : count >= 6 ? 120 : isBlocker ? 148 : 134;
      const h = loneSeat !== null ? 52 : count >= 6 ? 38 : isBlocker ? 44 : 42;
      return {
        row,
        x,
        y,
        w,
        h,
        tone: clusterTone(row.highestSeverity),
        loneSeat,
      };
    });
  }, [matrix.seats, plottedRows, readySeatKeys]);

  const chords = useMemo(() => {
    const items: Array<{
      readonly id: string;
      readonly topicKey: string;
      readonly seatKey: string;
      readonly path: string;
      readonly stance: "raised" | "explicit_pass";
      readonly severity: CouncilCellSeverity;
      readonly isFaultLine: boolean;
      readonly isActive: boolean;
    }> = [];
    for (const cluster of clusterLayout) {
      for (const pod of podLayout) {
        const cell = cluster.row.cellsBySeatKey[pod.seat.key];
        if (!cell || cell.stance === "silent") continue;
        const isFaultLine =
          cell.stance === "raised" &&
          cell.severity === "blocker" &&
          (cluster.loneSeat?.key === pod.seat.key || loneBlockerSet.has(pod.seat.key));
        const qx = round2(((pod.x + cluster.x) / 2) * 0.7 + CX * 0.3);
        const qy = round2(((pod.y + cluster.y) / 2) * 0.7 + CY * 0.3);
        const isActive =
          cluster.row.topicKey === (selectedRow?.topicKey ?? null) ||
          pod.seat.key === activeSeatKey;
        items.push({
          id: `${cluster.row.topicKey}::${pod.seat.key}`,
          topicKey: cluster.row.topicKey,
          seatKey: pod.seat.key,
          path: `M ${pod.x} ${pod.y} Q ${qx} ${qy} ${cluster.x} ${cluster.y}`,
          stance: cell.stance,
          severity: cell.severity,
          isFaultLine,
          isActive,
        });
      }
    }
    // Render active and fault-line chords last so they paint cleanly on top.
    return items.toSorted(
      (left, right) =>
        Number(left.isActive) - Number(right.isActive) ||
        Number(left.isFaultLine) - Number(right.isFaultLine),
    );
  }, [activeSeatKey, clusterLayout, loneBlockerSet, podLayout, selectedRow?.topicKey]);

  const ringSegments = useMemo(() => {
    const { counts } = matrix.roundSummary;
    const total = Math.max(1, counts.total);
    const unresolved = Math.max(
      0,
      counts.total -
        counts.approve -
        counts.caution -
        counts.changes -
        counts.block -
        counts.failed,
    );
    const buckets: ReadonlyArray<{
      readonly key: string;
      readonly count: number;
      readonly tone: string;
    }> = [
      { key: "approve", count: counts.approve, tone: "approve" },
      { key: "changes", count: counts.caution + counts.changes, tone: "changes" },
      { key: "block", count: counts.block, tone: "block" },
      { key: "failed", count: counts.failed, tone: "failed" },
      { key: "pending", count: unresolved, tone: "pending" },
    ].filter((bucket) => bucket.count > 0);
    const gap = buckets.length > 1 ? 0.06 : 0;
    let cursor = -Math.PI / 2;
    return buckets.map((bucket) => {
      const span = (bucket.count / total) * Math.PI * 2;
      const start = cursor + gap / 2;
      const end = Math.max(start + 0.02, cursor + span - gap / 2);
      cursor += span;
      return {
        key: bucket.key,
        tone: bucket.tone,
        d: buildRingSegmentPath(CX, CY, RING_R, start, end),
      };
    });
  }, [matrix.roundSummary]);

  const { counts, outcome } = matrix.roundSummary;
  const cautionAndChanges = counts.caution + counts.changes;
  const ratioText = `${counts.approve}/${cautionAndChanges}/${counts.block}`;
  const centerVerdict = outcomeLabel(outcome, t);

  return (
    <div className="syn-council-obs-layout" data-council-observatory="true">
      <section
        aria-label={t("Spatial argument observatory")}
        className="syn-council-panel syn-council-obs-stage syn-surface"
      >
        <div className="syn-council-panel-head syn-council-mono">
          <span>
            {currentRoundNumber != null
              ? t("Round {round} verdict topology", { round: currentRoundNumber })
              : t("Verdict topology")}
          </span>
          <span className="syn-council-obs-counts">
            {t("{ready}/{total} reported", { ready: counts.ready, total: counts.total })}
          </span>
          {hiddenSeatsCount > 0 ? (
            <span className="syn-council-obs-cap">
              {t("+{count} more seats", { count: hiddenSeatsCount })}
            </span>
          ) : null}
        </div>

        <div className="syn-council-obs-canvas">
          <svg
            className="syn-council-obs-svg"
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            preserveAspectRatio="xMidYMid meet"
            role="group"
            aria-label={t("Spatial argument observatory diagram")}
            data-observatory-svg="true"
          >
            {/* Subtle orbital axes & perimeter track */}
            <g className="syn-obs-grid" aria-hidden="true">
              <line x1={CX} y1={24} x2={CX} y2={VIEW_H - 24} />
              <line x1={32} y1={CY} x2={VIEW_W - 32} y2={CY} />
              <ellipse cx={CX} cy={CY} rx={POD_RX} ry={POD_RY} className="syn-obs-orbit" />
              <ellipse
                cx={CX}
                cy={CY}
                rx={CLUSTER_RX}
                ry={CLUSTER_RY}
                className="syn-obs-orbit-inner"
              />
            </g>

            {/* Argument chords connecting seats to topics (no chords for silent seats) */}
            <g data-observatory-chords="true">
              {chords.map((chord) => (
                <path
                  key={chord.id}
                  d={chord.path}
                  className={`syn-obs-chord${chord.isFaultLine ? " syn-obs-chord-fault" : ""}`}
                  data-observatory-chord={chord.id}
                  data-chord-stance={chord.stance}
                  data-chord-severity={chord.severity}
                  data-fault-line={chord.isFaultLine ? "true" : undefined}
                  data-active={chord.isActive ? "true" : "false"}
                />
              ))}
            </g>

            {/* Central verdict & coverage ring */}
            <g data-observatory-center="true" data-outcome={outcome}>
              <circle cx={CX} cy={CY} r={RING_R} className="syn-obs-ring-track" />
              {ringSegments.map((segment) => (
                <path
                  key={segment.key}
                  d={segment.d}
                  className="syn-obs-ring-seg"
                  data-ring-tone={segment.tone}
                />
              ))}
              <circle cx={CX} cy={CY} r={RING_R - 8} className="syn-obs-ring-core" />
              <text
                x={CX}
                y={CY - 5}
                textAnchor="middle"
                className="syn-obs-center-verdict"
                data-outcome={outcome}
              >
                {centerVerdict}
              </text>
              <text
                x={CX}
                y={CY + 11}
                textAnchor="middle"
                className="syn-obs-center-ratio"
                aria-label={t("{approve} approve, {changes} changes, {block} block", {
                  approve: counts.approve,
                  changes: cautionAndChanges,
                  block: counts.block,
                })}
              >
                {ratioText}
              </text>
              <text
                x={CX}
                y={CY + 25}
                textAnchor="middle"
                className="syn-obs-center-sub"
                data-observatory-ratio-legend="true"
                aria-hidden="true"
              >
                {"\u2713 / \u25B3 / \u2715"}
              </text>
            </g>

            {/* Severity-scaled issue cluster nodes */}
            <g data-observatory-clusters="true">
              {clusterLayout.map((cluster) => {
                const isSelected = cluster.row.topicKey === (selectedRow?.topicKey ?? null);
                const topicLabel = formatCouncilTopicLabel(
                  cluster.row.topicKey,
                  cluster.row.topicLabel,
                  t,
                );
                const sevLabel = formatCouncilSeverityLabel(cluster.row.highestSeverity, t);
                const delta = roundDelta?.statusByTopicKey[cluster.row.topicKey] ?? null;
                const lonePod = cluster.loneSeat ? podBySeatKey.get(cluster.loneSeat.key) : null;
                const activate = () =>
                  onSelectCoordinate({
                    topicKey: cluster.row.topicKey,
                    seatKey: pickBestSeatForTopic(matrix, cluster.row, loneBlockerSet),
                  });
                const x0 = round2(cluster.x - cluster.w / 2);
                const y0 = round2(cluster.y - cluster.h / 2);
                return (
                  <g
                    key={cluster.row.topicKey}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    aria-label={`${topicLabel} (${sevLabel})`}
                    className="syn-obs-cluster"
                    data-observatory-cluster={cluster.row.topicKey}
                    data-topic-key={cluster.row.topicKey}
                    data-severity={cluster.row.highestSeverity}
                    data-cluster-tone={cluster.tone}
                    data-selected={isSelected ? "true" : "false"}
                    data-lone-blocker={cluster.loneSeat !== null ? "true" : undefined}
                    onClick={activate}
                    onKeyDown={(event) => handleSvgButtonKeyDown(event, activate)}
                  >
                    <rect
                      x={x0}
                      y={y0}
                      width={cluster.w}
                      height={cluster.h}
                      rx={6}
                      className="syn-obs-cluster-box"
                    />
                    <text
                      x={cluster.x}
                      y={round2(y0 + 16)}
                      textAnchor="middle"
                      className="syn-obs-cluster-title"
                    >
                      {truncatePreview(topicLabel, cluster.w >= 140 ? 20 : 16)}
                    </text>
                    <text
                      x={cluster.x}
                      y={round2(y0 + 30)}
                      textAnchor="middle"
                      className="syn-obs-cluster-sev"
                      data-cluster-tone={cluster.tone}
                    >
                      {delta === "new" ? `[${sevLabel}] · ${t("NEW")}` : `[${sevLabel}]`}
                    </text>
                    {cluster.loneSeat !== null ? (
                      <text
                        x={cluster.x}
                        y={round2(y0 + 43)}
                        textAnchor="middle"
                        className="syn-obs-cluster-lone"
                      >
                        {t("LONE BLOCKER · {seat}", {
                          seat: lonePod?.badge ?? cluster.loneSeat.title,
                        })}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </g>

            {/* Provider-colored reviewer pods around the perimeter */}
            <g data-observatory-pods="true">
              {podLayout.map((pod) => {
                const isSelected = pod.seat.key === activeSeatKey;
                const isLoneBlocker = loneBlockerSet.has(pod.seat.key);
                const x0 = round2(pod.x - pod.w / 2);
                const y0 = round2(pod.y - pod.h / 2);
                const activate = () =>
                  onSelectCoordinate({
                    seatKey: pod.seat.key,
                    topicKey: pickBestTopicForSeat(
                      matrix,
                      pod.seat.key,
                      selectedRow?.topicKey ?? null,
                    ),
                  });
                const glyph =
                  pod.tone === "approve"
                    ? "\u2713"
                    : pod.tone === "block"
                      ? "\u2715"
                      : pod.tone === "failed"
                        ? "!"
                        : pod.tone === "changes"
                          ? "\u25B3"
                          : pod.tone === "pending"
                            ? "\u25CB"
                            : "\u2022";
                return (
                  <g
                    key={pod.seat.key}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    aria-label={`${pod.badge} ${pod.seat.title}`}
                    className="syn-obs-pod"
                    data-observatory-pod={pod.seat.key}
                    data-seat-key={pod.seat.key}
                    data-seat-index={
                      pod.seat.seatIndex === null ? undefined : String(pod.seat.seatIndex)
                    }
                    data-pod-tone={pod.tone}
                    data-selected={isSelected ? "true" : "false"}
                    data-lone-blocker={isLoneBlocker ? "true" : undefined}
                    onClick={activate}
                    onKeyDown={(event) => handleSvgButtonKeyDown(event, activate)}
                  >
                    <rect
                      x={x0}
                      y={y0}
                      width={pod.w}
                      height={pod.h}
                      rx={6}
                      className={`syn-obs-pod-box${pod.tone === "failed" ? " syn-obs-pod-box-failed" : ""}`}
                    />
                    <rect
                      x={round2(x0 + 1)}
                      y={y0}
                      width={round2(pod.w - 2)}
                      height={3}
                      rx={1.5}
                      fill={pod.seat.providerColorVar}
                    />
                    <text x={round2(x0 + 8)} y={round2(y0 + 21)} className="syn-obs-pod-badge">
                      {pod.badge}
                    </text>
                    <text x={round2(x0 + 30)} y={round2(y0 + 21)} className="syn-obs-pod-title">
                      {truncatePreview(pod.seat.title, pod.w >= 110 ? 11 : 8)}
                    </text>
                    <text
                      x={round2(x0 + pod.w - 11)}
                      y={round2(y0 + 21)}
                      textAnchor="middle"
                      className="syn-obs-pod-glyph"
                      data-pod-tone={pod.tone}
                    >
                      {glyph}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      </section>

      <CouncilReadingDesk
        row={selectedRow}
        seats={matrix.seats}
        inputsByKey={inputsByKey}
        focusedSeatKey={activeSeatKey}
        loneBlockerSeatKeys={loneBlockerSet}
        roundDelta={roundDelta}
        currentRoundNumber={currentRoundNumber}
        previousRoundNumber={previousRoundNumber}
        scrollRef={deskScrollRef}
        cardRefs={cardRefs}
        onScroll={onDeskScroll}
        onSelectSeat={(seat) =>
          onSelectCoordinate({
            seatKey: seat.key,
            topicKey: selectedRow?.topicKey ?? activeTopicKey,
          })
        }
        onInspectSeat={onInspectSeat}
        onOpenRawReport={onOpenRawReport}
      />
    </div>
  );
}

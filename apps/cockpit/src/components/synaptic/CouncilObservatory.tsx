import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilTopicLabel,
  type CouncilCellSeverity,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
} from "../../state/councilMatrix.ts";
import type { CouncilSignalFilter } from "../../state/councilSessionCache.ts";
import { isUnclaimedEscape } from "../../state/escapeLayers.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import {
  DeltaBadge,
  InspectSeatButton,
  RawReportButton,
  SeverityPill,
  bestSeatForRow,
  formatLoneSeverity,
  formatProvenance,
  partitionRowsBySignal,
  resolveDistinctEvidenceExcerpt,
  shortSeatTitle,
  type CouncilViewContext,
} from "./CouncilEvidence.tsx";
import { CouncilEmptyFindings, CouncilReadingDesk } from "./CouncilReadingDesk.tsx";

const COMPACT_TRACK_SEAT_CAP = 8;
const MAX_RAISER_CHIPS = 5;

const SEAT_TONE_GLYPHS = {
  approve: "\u2713",
  block: "\u2715",
  failed: "!",
  changes: "\u25B3",
  pending: "\u25CB",
  neutral: "\u2022",
} as const;

function seatVerdictTone({
  reportState,
  verdict,
}: CouncilMatrixSeat): keyof typeof SEAT_TONE_GLYPHS {
  if (reportState === "pending" || reportState === "missing") return "pending";
  if (reportState === "failed") return "failed";
  // A preview without a stated hold has no verdict yet.
  if (reportState === "partial" && verdict.kind === "neutral") return "pending";
  return verdict.kind === "warning" ? "changes" : verdict.kind;
}

const SEVERITY_GLYPHS: Readonly<Record<CouncilCellSeverity, string>> = {
  blocker: "\u25B2",
  major: "\u25C6",
  risk: "\u25C6",
  minor: "\u2022",
  note: "\u2022",
  pass: "\u2713",
  na: "\u25CB",
};

export function CoverageBar({
  row,
  denominator,
}: {
  readonly row: CouncilMatrixTopicRow;
  readonly denominator: number;
}) {
  const percent = Math.min(100, Math.round((row.raisedCount / denominator) * 100));
  return (
    <span className="syn-obs-coverage-bar" aria-hidden="true">
      <span
        className="syn-obs-coverage-fill"
        data-severity={row.highestSeverity}
        style={{ width: `${percent}%` }}
      />
    </span>
  );
}

function SeatCoverageTrack({
  row,
  seats,
}: {
  readonly row: CouncilMatrixTopicRow;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
}) {
  const t = useT("council");
  const denominator = Math.max(1, row.activeSeatCount || seats.length);
  return (
    <span
      className="syn-obs-coverage"
      title={t("{raised} of {total} seats raised · {silent} silent (SILENT ≠ PASS)", {
        raised: row.raisedCount,
        total: denominator,
        silent: row.silentCount,
      })}
    >
      <span className="syn-obs-coverage-ratio">
        {row.raisedCount}/{denominator}
      </span>
      {seats.length > COMPACT_TRACK_SEAT_CAP ? (
        <CoverageBar row={row} denominator={denominator} />
      ) : (
        <span className="syn-obs-pips" aria-hidden="true">
          {seats.map((seat) => (
            <span
              key={seat.key}
              className="syn-obs-pip"
              data-stance={row.cellsBySeatKey[seat.key]?.stance ?? "silent"}
              data-severity={row.cellsBySeatKey[seat.key]?.severity ?? "na"}
            />
          ))}
        </span>
      )}
    </span>
  );
}

function SignalCard({
  context,
  row,
  isLoneLane,
  isSelected,
  visibleSeats,
  onOpen,
}: {
  readonly context: CouncilViewContext;
  readonly row: CouncilMatrixTopicRow;
  readonly isLoneLane: boolean;
  readonly isSelected: boolean;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly onOpen: () => void;
}) {
  const t = useT("council");
  const { matrix, badgeBySeatKey } = context;
  const { highestSeverity, topicKey, cellsBySeatKey } = row;
  const isEscalation = row.uniqueEscalationSeatKey !== null;
  const leadSeat = matrix.seats.find((seat) => seat.key === bestSeatForRow(context, row));
  const leadBadge = leadSeat === undefined ? "S" : (badgeBySeatKey.get(leadSeat.key) ?? "S");
  const escalation = !isEscalation
    ? null
    : highestSeverity === "blocker"
      ? t("ONLY {seat} BLOCKS", { seat: leadBadge })
      : t("ONLY {seat} MAJOR", { seat: leadBadge });
  const provenance = formatProvenance(row, t);

  const leadCell = leadSeat === undefined ? undefined : cellsBySeatKey[leadSeat.key];
  let takeaway: string | null = null;
  if (leadCell !== undefined && leadCell.stance !== "silent") {
    const label = formatCouncilCellLabel(leadCell, topicKey, t);
    const { showLabel, bodyText } = resolveDistinctEvidenceExcerpt(label, leadCell.excerpt);
    const text = bodyText ?? (showLabel ? label : "");
    if (text !== "" && text.toLowerCase() !== row.topicLabel.toLowerCase()) takeaway = text;
  }
  const raisingSeats = isLoneLane
    ? []
    : matrix.seats
        .filter((seat) => cellsBySeatKey[seat.key]?.stance === "raised")
        .toSorted(
          (left, right) =>
            councilSeverityRank(cellsBySeatKey[left.key]!.severity) -
            councilSeverityRank(cellsBySeatKey[right.key]!.severity),
        );
  const nameSeat = (seat: CouncilMatrixSeat) =>
    `${badgeBySeatKey.get(seat.key) ?? "S"} ${shortSeatTitle(seat, 18)}`;

  return (
    <article
      className={`syn-obs-card${isLoneLane ? " syn-obs-card-lone" : ""}`}
      {...(isLoneLane
        ? { "data-observatory-lone-card": topicKey }
        : { "data-observatory-card": topicKey })}
      data-topic-key={topicKey}
      data-severity={highestSeverity}
      data-selected={isSelected ? "true" : "false"}
      data-lone-blocker={
        highestSeverity === "blocker" && (isLoneLane || isEscalation) ? "true" : undefined
      }
      data-escalation-dissent={isLoneLane && isEscalation ? "true" : undefined}
    >
      <div
        role="button"
        tabIndex={0}
        className="syn-obs-card-btn"
        aria-pressed={isSelected}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpen();
          }
        }}
      >
        <div className="syn-obs-card-top">
          <div className="syn-obs-card-badges">
            {isLoneLane ? (
              <span className="syn-obs-lone-pill" data-severity={highestSeverity}>
                <span aria-hidden="true">{SEVERITY_GLYPHS[highestSeverity]}</span>
                {escalation ?? formatLoneSeverity(highestSeverity, t)}
              </span>
            ) : (
              <>
                <SeverityPill severity={highestSeverity} />
                {row.hasSeveritySplit ? (
                  <span className="syn-obs-meta-tag" data-tag-tone="split">
                    {t("SPLIT")}
                  </span>
                ) : null}
                {escalation !== null ? (
                  <span className="syn-obs-meta-tag" data-tag-tone="escalation">
                    {escalation}
                  </span>
                ) : null}
              </>
            )}
            <DeltaBadge topicKey={topicKey} roundDelta={context.roundDelta} />
          </div>
          <SeatCoverageTrack row={row} seats={visibleSeats} />
        </div>

        <h3 className="syn-obs-card-title">
          {formatCouncilTopicLabel(topicKey, row.topicLabel, t)}
        </h3>
        {isLoneLane && leadSeat !== undefined ? (
          <div className="syn-obs-lone-meta" style={seatColorStyle(leadSeat.providerColorVar)}>
            <span className="syn-council-dot" aria-hidden="true" />
            <span className="syn-obs-lone-seat">{nameSeat(leadSeat)}</span>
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
                  : t("1 raised · {silent} silent (SILENT ≠ PASS)", { silent: row.silentCount })}
            </span>
          </div>
        ) : null}
        {takeaway === null ? null : isLoneLane ? (
          <blockquote className="syn-obs-lone-quote">{takeaway}</blockquote>
        ) : (
          <p className="syn-obs-card-summary">{takeaway}</p>
        )}
        {provenance !== null ? <p className="syn-obs-card-provenance">{provenance}</p> : null}

        {isLoneLane ? null : (
          <div className="syn-obs-card-foot">
            <span className="syn-obs-raiser-chips">
              {raisingSeats.slice(0, MAX_RAISER_CHIPS).map((seat) => {
                const { severity } = cellsBySeatKey[seat.key]!;
                return (
                  <span
                    key={seat.key}
                    className="syn-obs-raiser-chip"
                    style={seatColorStyle(seat.providerColorVar)}
                    data-severity={severity}
                  >
                    <span className="syn-council-dot" aria-hidden="true" />
                    <span>{nameSeat(seat)}</span>
                    <span aria-hidden="true">{SEVERITY_GLYPHS[severity]}</span>
                  </span>
                );
              })}
              {raisingSeats.length > MAX_RAISER_CHIPS ? (
                <span className="syn-obs-raiser-more">
                  +{raisingSeats.length - MAX_RAISER_CHIPS}
                </span>
              ) : null}
            </span>
            <span className="syn-obs-card-cue">
              {t("Inspect {count} seats", { count: raisingSeats.length })}
            </span>
          </div>
        )}
      </div>

      {isLoneLane && leadSeat !== undefined ? (
        <div className="syn-obs-lone-actions">
          <InspectSeatButton context={context} seat={leadSeat} topicKey={topicKey} />
          <RawReportButton context={context} seat={leadSeat} topicKey={topicKey} />
        </div>
      ) : null}
    </article>
  );
}

export function CouncilObservatory({
  context,
  visibleSeats,
  activeTopicKey,
  signalFilter,
  deskOpen,
  deskScrollRef,
  onDeskOpenChange,
  onShowAllSignals,
}: {
  readonly context: CouncilViewContext;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly activeTopicKey: string | null;
  readonly signalFilter: CouncilSignalFilter;
  readonly deskOpen: boolean;
  readonly deskScrollRef: (el: HTMLDivElement | null) => void;
  readonly onDeskOpenChange: (open: boolean) => void;
  readonly onShowAllSignals: () => void;
}) {
  const t = useT("council");
  const { matrix, badgeBySeatKey, loneBlockerSet, onSelectCoordinate } = context;
  const [filterSeatKey, setFilterSeatKey] = useState<string | null>(null);
  // "All" opens the tail by default; an operator's toggle holds until the filter changes.
  const [tailToggle, setTailToggle] = useState<{
    readonly filter: CouncilSignalFilter;
    readonly open: boolean;
  } | null>(null);
  const isTailOpen = tailToggle?.filter === signalFilter ? tailToggle.open : signalFilter === "all";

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

  const activeFilterKey = visibleSeats.some((seat) => seat.key === filterSeatKey)
    ? filterSeatKey
    : null;

  const { findings, convergingRows, loneHighRows, lowSignalRows } = useMemo(() => {
    const lanes = partitionRowsBySignal(
      activeFilterKey === null
        ? matrix.rows
        : matrix.rows.filter((row) => row.cellsBySeatKey[activeFilterKey]?.stance !== "silent"),
    );
    const bySeverity = (left: CouncilMatrixTopicRow, right: CouncilMatrixTopicRow) =>
      councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity) ||
      right.raisedCount - left.raisedCount;
    return {
      findings: lanes.findings,
      convergingRows: lanes.converging.toSorted(bySeverity),
      // Dual placement: a converging finding with one high-severity escalator is also a lone signal.
      loneHighRows: [
        ...lanes.loneHigh,
        ...lanes.converging.filter((row) => row.uniqueEscalationSeatKey !== null),
      ].toSorted(
        (left, right) =>
          councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity),
      ),
      lowSignalRows: lanes.lowSignal.toSorted(bySeverity),
    };
  }, [activeFilterKey, matrix.rows]);
  const hasFindings = matrix.rows.some((row) => row.topicKey !== "bucket:summary");

  const selectedRow =
    matrix.rows.find((row) => row.topicKey === activeTopicKey) ??
    convergingRows[0] ??
    loneHighRows[0] ??
    matrix.rows[0] ??
    null;
  const isSelected = (row: CouncilMatrixTopicRow) =>
    deskOpen && row.topicKey === selectedRow?.topicKey;
  const openCard = (row: CouncilMatrixTopicRow) => {
    onSelectCoordinate({ topicKey: row.topicKey, seatKey: bestSeatForRow(context, row) });
    onDeskOpenChange(true);
  };

  const renderLane = (
    kind: "converging" | "lone",
    rows: ReadonlyArray<CouncilMatrixTopicRow>,
    copy: { readonly name: string; readonly heading: string; readonly empty: string },
  ) => (
    <section
      aria-label={copy.name}
      className={`syn-obs-lane${kind === "lone" ? " syn-obs-lane-lone" : ""}`}
      data-observatory-lane={kind}
    >
      <div className="syn-obs-lane-head syn-council-mono">
        <span>{copy.heading}</span>
        <span className="syn-council-desk-count">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <p className="syn-obs-lane-empty">{copy.empty}</p>
      ) : (
        <div className="syn-obs-card-list">
          {rows.map((row) => (
            <SignalCard
              key={row.topicKey}
              context={context}
              row={row}
              isLoneLane={kind === "lone"}
              isSelected={isSelected(row)}
              visibleSeats={visibleSeats}
              onOpen={() => openCard(row)}
            />
          ))}
        </div>
      )}
    </section>
  );

  const TailChevron = isTailOpen ? ChevronDown : ChevronRight;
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
              aria-pressed={activeFilterKey === null}
              onClick={() => setFilterSeatKey(null)}
            >
              {t("All seats")}
            </button>
            {visibleSeats.map((seat) => {
              const tone = seatVerdictTone(seat);
              const isActive = activeFilterKey === seat.key;
              return (
                <button
                  key={seat.key}
                  type="button"
                  className="syn-obs-seat-chip"
                  style={seatColorStyle(seat.providerColorVar)}
                  aria-pressed={isActive}
                  data-observatory-seat-chip={seat.key}
                  data-lone-blocker={loneBlockerSet.has(seat.key) ? "true" : undefined}
                  title={seat.title}
                  onClick={() => setFilterSeatKey(isActive ? null : seat.key)}
                >
                  <span className="syn-council-dot" aria-hidden="true" />
                  <span className="syn-obs-seat-chip-label">
                    {badgeBySeatKey.get(seat.key)} {shortSeatTitle(seat, 18)}
                  </span>
                  <span className="syn-obs-seat-chip-glyph" data-pod-tone={tone} aria-hidden="true">
                    {SEAT_TONE_GLYPHS[tone]}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="syn-obs-board-scroll">
          {!hasFindings ? (
            <CouncilEmptyFindings context={context} seats={visibleSeats} />
          ) : findings.length === 0 ? (
            <p className="syn-council-empty">{t("No findings raised by the selected seat.")}</p>
          ) : (
            <>
              <div
                className={`syn-obs-zones${loneHighRows.length === 0 ? " syn-obs-zones-no-lone" : ""}`}
              >
                {renderLane("converging", convergingRows, {
                  name: t("Converging findings"),
                  heading: t("Converging findings · 2+ seats"),
                  empty: t("No multi-seat converging findings yet."),
                })}
                {renderLane("lone", loneHighRows, {
                  name: t("Lone high-criticality findings"),
                  heading: t("Lone high-criticality · 1 seat ≥ major/risk"),
                  empty: t("No lone blockers, majors, or risks raised."),
                })}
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
                      aria-expanded={isTailOpen}
                      onClick={() => setTailToggle({ filter: signalFilter, open: !isTailOpen })}
                    >
                      <TailChevron size={13} aria-hidden="true" />
                      <span>
                        {lowSignalRows.length === 1
                          ? t("1 low-signal single-seat note")
                          : t("{count} low-signal single-seat notes", {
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
                  {isTailOpen ? (
                    <ul className="syn-obs-tail-list">
                      {lowSignalRows.map((row) => (
                        <li key={row.topicKey}>
                          <button
                            type="button"
                            className="syn-obs-tail-row"
                            aria-pressed={isSelected(row)}
                            data-observatory-card={row.topicKey}
                            data-topic-key={row.topicKey}
                            data-severity={row.highestSeverity}
                            onClick={() => openCard(row)}
                          >
                            <SeverityPill severity={row.highestSeverity} />
                            <span className="syn-obs-tail-title">
                              {formatCouncilTopicLabel(row.topicKey, row.topicLabel, t)}
                            </span>
                            <span className="syn-council-seat-num">
                              {badgeBySeatKey.get(bestSeatForRow(context, row) ?? "")}
                            </span>
                            <span className="syn-obs-tail-ratio">
                              {row.raisedCount}/{Math.max(1, row.activeSeatCount)}
                            </span>
                          </button>
                        </li>
                      ))}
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
          context={context}
          row={selectedRow}
          scrollRef={deskScrollRef}
          onClose={() => onDeskOpenChange(false)}
        />
      ) : null}
    </div>
  );
}

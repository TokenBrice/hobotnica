import { ChevronDown, ChevronRight, Columns2, Eye, X } from "lucide-react";
import { useMemo, useState, type MutableRefObject, type ReactNode } from "react";

import { useT } from "../../i18n/index.ts";
import {
  councilSeverityPips,
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  type CouncilCellSeverity,
  type CouncilMatrixCell,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
} from "../../state/councilMatrix.ts";
import { formatSeatIdentityBadge } from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";

const ICON_SIZE = 13;

export function SeverityPill({
  severity,
  title,
}: {
  readonly severity: CouncilCellSeverity;
  readonly title?: string | undefined;
}) {
  const t = useT("council");
  const pips = councilSeverityPips(severity);
  return (
    <span className="syn-sev" data-sev={severity} data-pips={pips} title={title}>
      {pips > 0 ? (
        <span className="syn-sev-pips" aria-hidden="true">
          {Array.from({ length: pips }, (_, index) => (
            <i key={index} />
          ))}
        </span>
      ) : null}
      {formatCouncilSeverityLabel(severity, t)}
    </span>
  );
}

const SNIPPET_TOKEN_PATTERN =
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/.*$|\b(?:const|let|var|function|return|if|else|for|while|import|from|export|async|await|new|class|type|interface|def|fn|pub|match|true|false|null|undefined|None|self)\b|\b\d+(?:\.\d+)?\b)/gu;

function tokenClassName(token: string): string {
  if (token.startsWith("//")) return "syn-tok-c";
  if (/^["'`]/u.test(token)) return "syn-tok-s";
  if (/^\d/u.test(token)) return "syn-tok-n";
  return "syn-tok-k";
}

function highlightSnippet(code: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let offset = 0;
  for (const line of code.split("\n")) {
    const lineKey = `l${offset}`;
    if (offset > 0) nodes.push("\n");
    if (/^\+(?!\+\+)/u.test(line) || /^-(?!--)/u.test(line)) {
      nodes.push(
        <span key={lineKey} className={line.startsWith("+") ? "syn-tok-add" : "syn-tok-del"}>
          {line}
        </span>,
      );
    } else if (/^\s*#/u.test(line)) {
      nodes.push(
        <span key={lineKey} className="syn-tok-c">
          {line}
        </span>,
      );
    } else {
      let cursor = 0;
      for (const match of line.matchAll(SNIPPET_TOKEN_PATTERN)) {
        const start = match.index;
        if (start > cursor) nodes.push(line.slice(cursor, start));
        nodes.push(
          <span key={`t${offset + start}`} className={tokenClassName(match[0])}>
            {match[0]}
          </span>,
        );
        cursor = start + match[0].length;
      }
      if (cursor < line.length) nodes.push(line.slice(cursor));
    }
    offset += line.length + 1;
  }
  return nodes;
}

export function formatCouncilSeatShortBadge(
  seat: Pick<CouncilMatrixSeat, "seatIndex" | "waveId">,
  fallbackIndex: number,
  waveRoundByWaveId?: ReadonlyMap<string, number> | null,
  isMixedWave?: boolean,
): string {
  const base = seat.seatIndex !== null ? `S${seat.seatIndex}` : `S${fallbackIndex + 1}`;
  if (isMixedWave && waveRoundByWaveId) {
    const round = waveRoundByWaveId.get(seat.waveId);
    if (round !== undefined) return `R${round}·${base}`;
  }
  return base;
}

/** Avoids rendering the same opening sentence twice when excerpt starts with cellLabel. */
export function resolveDistinctEvidenceExcerpt(
  cellLabel: string,
  excerpt: string,
): { readonly showLabel: boolean; readonly bodyText: string | null } {
  const trimmedLabel = cellLabel.trim();
  const trimmedExcerpt = excerpt.trim();
  if (trimmedExcerpt.length === 0) {
    return { showLabel: trimmedLabel.length > 0, bodyText: null };
  }
  if (trimmedLabel.length === 0) {
    return { showLabel: false, bodyText: trimmedExcerpt };
  }
  const normalizedLabel = trimmedLabel.replace(/…$/u, "").trim().toLowerCase();
  const normalizedExcerpt = trimmedExcerpt.toLowerCase();
  if (normalizedExcerpt === normalizedLabel || normalizedExcerpt === trimmedLabel.toLowerCase()) {
    return { showLabel: true, bodyText: null };
  }
  if (normalizedLabel.length >= 16 && normalizedExcerpt.startsWith(normalizedLabel)) {
    return { showLabel: false, bodyText: trimmedExcerpt };
  }
  return { showLabel: true, bodyText: trimmedExcerpt };
}

export interface CouncilReadingDeskProps {
  readonly row: CouncilMatrixTopicRow | null;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly focusedSeatKey: string | null;
  readonly loneBlockerSeatKeys: ReadonlySet<string>;
  readonly waveRoundByWaveId?: ReadonlyMap<string, number> | undefined;
  readonly isMixedWave?: boolean | undefined;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly scrollRef?: ((el: HTMLDivElement | null) => void) | undefined;
  readonly cardRefs?: MutableRefObject<Map<string, HTMLElement>> | undefined;
  readonly onScroll?: ((scrollTop: number) => void) | undefined;
  readonly onSelectSeat: (seat: CouncilMatrixSeat) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
  readonly onClose?: (() => void) | undefined;
}

interface DeskEntry {
  readonly seat: CouncilMatrixSeat;
  readonly cell: CouncilMatrixCell;
  readonly order: number;
}

export function CouncilReadingDesk({
  row,
  seats,
  inputsByKey,
  focusedSeatKey,
  loneBlockerSeatKeys,
  waveRoundByWaveId,
  isMixedWave = false,
  roundDelta,
  currentRoundNumber,
  previousRoundNumber,
  scrollRef,
  cardRefs,
  onScroll,
  onSelectSeat,
  onInspectSeat,
  onOpenRawReport,
  onCompareTopicInRaw,
  onClose,
}: CouncilReadingDeskProps) {
  const t = useT("council");
  const [expandedSilentTopicKey, setExpandedSilentTopicKey] = useState<string | null>(null);

  const displayTopic = row ? formatCouncilTopicLabel(row.topicKey, row.topicLabel, t) : null;
  const deltaStatus = row ? (roundDelta?.statusByTopicKey[row.topicKey] ?? null) : null;
  const silentOpen = row !== null && expandedSilentTopicKey === row.topicKey;

  const { raisedEntries, explicitPassEntries, silentEntries, unavailableEntries } = useMemo(() => {
    if (row === null) {
      return {
        raisedEntries: [] as ReadonlyArray<DeskEntry>,
        explicitPassEntries: [] as ReadonlyArray<DeskEntry>,
        silentEntries: [] as ReadonlyArray<DeskEntry>,
        unavailableEntries: [] as ReadonlyArray<DeskEntry>,
      };
    }
    const raised: DeskEntry[] = [];
    const passed: DeskEntry[] = [];
    const silent: DeskEntry[] = [];
    const unavailable: DeskEntry[] = [];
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
  }, [loneBlockerSeatKeys, row, seats]);

  const headerTargetSeat =
    seats.find((seat) => seat.key === focusedSeatKey) ??
    raisedEntries[0]?.seat ??
    explicitPassEntries[0]?.seat ??
    seats[0] ??
    null;

  const renderCard = (
    { seat, cell, order }: DeskEntry,
    sectionKind: "raised" | "explicit_pass",
  ) => {
    const isFocused = focusedSeatKey === seat.key;
    const input = inputsByKey.get(seat.key);
    const seatBadge = isMixedWave
      ? formatCouncilSeatShortBadge(seat, order, waveRoundByWaveId, true)
      : formatSeatIdentityBadge(seat.seatIndex, t);
    const isLoneBlocker =
      sectionKind === "raised" && cell.severity === "blocker" && loneBlockerSeatKeys.has(seat.key);
    const cellLabel = row ? formatCouncilCellLabel(cell, row.topicKey, t) : cell.label;
    const { showLabel, bodyText } = resolveDistinctEvidenceExcerpt(cellLabel, cell.excerpt);

    return (
      <article
        key={seat.key}
        ref={(node) => {
          if (!cardRefs) return;
          if (node) cardRefs.current.set(seat.key, node);
          else cardRefs.current.delete(seat.key);
        }}
        className="syn-council-evidence"
        style={seatColorStyle(seat.providerColorVar)}
        data-evidence-seat-key={seat.key}
        data-evidence-stance={cell.stance}
        data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
        data-focused-passage={isFocused ? "true" : undefined}
        data-lone-blocker={isLoneBlocker ? "true" : undefined}
        aria-label={t("{seat} on {topic}", {
          seat: seat.title,
          topic: displayTopic ?? row?.topicLabel ?? "",
        })}
        onClick={() => onSelectSeat(seat)}
      >
        <div className="syn-council-evidence-head">
          <button
            type="button"
            className="syn-council-evidence-select"
            aria-pressed={isFocused}
            data-select-seat={seat.key}
            title={seat.title}
            onClick={(event) => {
              event.stopPropagation();
              onSelectSeat(seat);
            }}
          >
            <span className="syn-council-dot" aria-hidden="true" />
            {seatBadge !== null ? (
              <span className="syn-council-seat-num" data-seat-index-badge={String(seat.seatIndex)}>
                {seatBadge}
              </span>
            ) : null}
            <span className="syn-council-evidence-title">{seat.title}</span>
          </button>
          {isLoneBlocker ? (
            <span className="syn-council-lone-chip" data-lone-blocker-chip="true">
              {t("LONE BLOCKER")}
            </span>
          ) : null}
          <SeverityPill severity={cell.severity} />
        </div>
        <div className="syn-council-evidence-source">
          <span>{seat.modelLabel ?? seat.providerKey}</span>
          <span className="syn-council-evidence-actions">
            {input ? (
              <button
                type="button"
                className="syn-council-link-btn"
                data-report-seat={seat.subagentId}
                data-council-focus={JSON.stringify([
                  "inspect",
                  seat.subagentId,
                  row?.topicKey ?? "",
                ])}
                aria-label={t("Inspect {title}", { title: seat.title })}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectSeat(seat);
                  onInspectSeat(input.agent);
                }}
              >
                <Eye size={ICON_SIZE} aria-hidden="true" />
                {t("Inspect seat")}
              </button>
            ) : null}
            {onOpenRawReport && row ? (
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
                <Columns2 size={ICON_SIZE} aria-hidden="true" />
                {t("Raw report")}
              </button>
            ) : null}
          </span>
        </div>
        {showLabel ? <p className="syn-council-evidence-label">{cellLabel}</p> : null}
        {bodyText !== null ? <p className="syn-council-evidence-text">{bodyText}</p> : null}
        {cell.codeSnippet ? (
          <pre className="syn-council-code">
            <code>{highlightSnippet(cell.codeSnippet)}</code>
          </pre>
        ) : null}
      </article>
    );
  };

  return (
    <aside
      aria-label={t("Multi-seat reading desk")}
      data-council-reading-desk="true"
      className="syn-council-panel syn-council-desk syn-surface-rim"
    >
      <div className="syn-council-desk-header">
        <div className="syn-council-desk-eyebrow syn-council-mono">
          <span>{t("Multi-seat reading desk")}</span>
          <span className="syn-council-evidence-actions">
            {row && onCompareTopicInRaw && raisedEntries.length >= 2 ? (
              <button
                type="button"
                className="syn-council-link-btn"
                data-open-raw-columns="true"
                onClick={() =>
                  onCompareTopicInRaw(
                    row.topicKey,
                    raisedEntries.map((entry) => entry.seat.key),
                  )
                }
              >
                <Columns2 size={ICON_SIZE} aria-hidden="true" />
                {t("Compare {count} seats in Raw Columns", { count: raisedEntries.length })}
              </button>
            ) : row && onOpenRawReport && headerTargetSeat ? (
              <button
                type="button"
                className="syn-council-link-btn"
                data-open-raw-columns="true"
                onClick={() => onOpenRawReport(headerTargetSeat, row.topicKey)}
              >
                <Columns2 size={ICON_SIZE} aria-hidden="true" />
                {t("Open in Raw Columns")}
              </button>
            ) : null}
            {onClose ? (
              <button
                type="button"
                className="syn-council-icon-btn"
                data-close-reading-desk="true"
                aria-label={t("Close reading desk")}
                onClick={onClose}
              >
                <X size={14} aria-hidden="true" />
              </button>
            ) : null}
          </span>
        </div>
        {row ? (
          <div className="syn-council-desk-title-row">
            <h3 className="syn-council-desk-title" data-desk-topic-key={row.topicKey}>
              {displayTopic}
            </h3>
            <SeverityPill severity={row.highestSeverity} />
            {deltaStatus !== null ? (
              <span className="syn-council-delta-badge" data-topic-delta={deltaStatus}>
                {deltaStatus === "new" ? t("NEW") : t("PERSISTENT")}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div
        ref={scrollRef}
        className="syn-council-desk-body"
        onScroll={(event) => onScroll?.(event.currentTarget.scrollTop)}
      >
        {row === null ? (
          seats.length === 0 ? (
            <p className="syn-council-empty">{t("Select a topic or seat to inspect findings.")}</p>
          ) : (
            <div className="syn-council-desk-section" data-reading-desk-section="seats">
              <p className="syn-council-empty">{t("No findings to align yet.")}</p>
              <ul className="syn-council-silent-list">
                {seats.map((seat) => {
                  const input = inputsByKey.get(seat.key);
                  const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
                  return (
                    <li
                      key={seat.key}
                      className="syn-council-silent-row"
                      style={seatColorStyle(seat.providerColorVar)}
                      data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
                      data-focused-passage={focusedSeatKey === seat.key ? "true" : undefined}
                    >
                      <span className="syn-council-dot" aria-hidden="true" />
                      {seatBadge !== null ? (
                        <span className="syn-council-seat-num">{seatBadge}</span>
                      ) : null}
                      <span className="syn-council-silent-title">{seat.title}</span>
                      {input ? (
                        <button
                          type="button"
                          className="syn-council-link-btn"
                          data-report-seat={seat.subagentId}
                          data-seat-key={seat.key}
                          aria-label={t("Inspect {title}", { title: seat.title })}
                          onClick={() => {
                            onSelectSeat(seat);
                            onInspectSeat(input.agent);
                          }}
                        >
                          <Eye size={ICON_SIZE} aria-hidden="true" />
                          {t("Inspect seat")}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )
        ) : (
          <>
            {raisedEntries.length > 0 ? (
              <section
                aria-label={t("Objections and findings")}
                data-reading-desk-section="raised"
                className="syn-council-desk-section"
              >
                <div className="syn-council-desk-section-head syn-council-mono">
                  <span>{t("Objections & findings")}</span>
                  <span className="syn-council-desk-count">{raisedEntries.length}</span>
                </div>
                <div className="syn-council-desk-cards">
                  {raisedEntries.map((entry) => renderCard(entry, "raised"))}
                </div>
              </section>
            ) : null}

            {explicitPassEntries.length > 0 ? (
              <section
                aria-label={t("Explicit clearances")}
                data-reading-desk-section="explicit_pass"
                className="syn-council-desk-section syn-council-desk-pass"
              >
                <div className="syn-council-desk-section-head syn-council-mono">
                  <span>{t("Explicit clearances")}</span>
                  <span className="syn-council-desk-count">{explicitPassEntries.length}</span>
                </div>
                <div className="syn-council-desk-cards">
                  {explicitPassEntries.map((entry) => renderCard(entry, "explicit_pass"))}
                </div>
              </section>
            ) : null}

            {silentEntries.length > 0 ? (
              <section
                aria-label={t("Silent seats")}
                data-reading-desk-section="silent"
                className="syn-council-desk-silent"
              >
                <button
                  type="button"
                  className="syn-council-silent-toggle"
                  aria-expanded={silentOpen}
                  data-silent-disclosure="true"
                  onClick={() => setExpandedSilentTopicKey(silentOpen ? null : row.topicKey)}
                >
                  {silentOpen ? (
                    <ChevronDown size={ICON_SIZE} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={ICON_SIZE} aria-hidden="true" />
                  )}
                  <span className="syn-council-silent-label">
                    {silentEntries.length === 1
                      ? t("{count} seat did not raise this topic (SILENT ≠ PASS)", { count: 1 })
                      : t("{count} seats did not raise this topic (SILENT ≠ PASS)", {
                          count: silentEntries.length,
                        })}
                  </span>
                </button>
                {silentOpen ? (
                  <ul className="syn-council-silent-list" data-silent-seats-list="true">
                    {silentEntries.map(({ seat, cell }) => {
                      const input = inputsByKey.get(seat.key);
                      const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
                      return (
                        <li
                          key={seat.key}
                          className="syn-council-silent-row"
                          style={seatColorStyle(seat.providerColorVar)}
                          data-evidence-seat-key={seat.key}
                          data-evidence-stance="silent"
                          data-focused-passage={focusedSeatKey === seat.key ? "true" : undefined}
                        >
                          <span className="syn-council-dot" aria-hidden="true" />
                          {seatBadge !== null ? (
                            <span className="syn-council-seat-num">{seatBadge}</span>
                          ) : null}
                          <span className="syn-council-silent-title">{seat.title}</span>
                          <span className="syn-council-silent-status syn-council-mono">
                            {formatCouncilCellLabel(cell, row.topicKey, t)}
                          </span>
                          {input ? (
                            <button
                              type="button"
                              className="syn-council-link-btn"
                              data-report-seat={seat.subagentId}
                              aria-label={t("Inspect {title}", { title: seat.title })}
                              onClick={() => {
                                onSelectSeat(seat);
                                onInspectSeat(input.agent);
                              }}
                            >
                              {t("Inspect seat")}
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            ) : null}

            {unavailableEntries.length > 0 ? (
              <section
                aria-label={t("Not reported")}
                data-reading-desk-section="unavailable"
                className="syn-council-desk-section"
              >
                <div className="syn-council-desk-section-head syn-council-mono">
                  <span>{t("Not reported")}</span>
                  <span className="syn-council-desk-count">{unavailableEntries.length}</span>
                </div>
                <ul className="syn-council-silent-list" data-unavailable-seats-list="true">
                  {unavailableEntries.map(({ seat, cell }) => {
                    const input = inputsByKey.get(seat.key);
                    const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
                    return (
                      <li
                        key={seat.key}
                        className="syn-council-silent-row"
                        style={seatColorStyle(seat.providerColorVar)}
                        data-evidence-seat-key={seat.key}
                        data-report-state={seat.reportState}
                        data-focused-passage={focusedSeatKey === seat.key ? "true" : undefined}
                      >
                        <span className="syn-council-dot" aria-hidden="true" />
                        {seatBadge !== null ? (
                          <span className="syn-council-seat-num">{seatBadge}</span>
                        ) : null}
                        <span className="syn-council-silent-title">{seat.title}</span>
                        <span className="syn-council-silent-status syn-council-mono">
                          {formatCouncilCellLabel(cell, row.topicKey, t)}
                        </span>
                        {input ? (
                          <button
                            type="button"
                            className="syn-council-link-btn"
                            data-report-seat={seat.subagentId}
                            aria-label={t("Inspect {title}", { title: seat.title })}
                            onClick={() => {
                              onSelectSeat(seat);
                              onInspectSeat(input.agent);
                            }}
                          >
                            {t("Inspect seat")}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {deltaStatus !== null && currentRoundNumber != null && previousRoundNumber != null ? (
              <div className="syn-council-round-note" data-reading-desk-round-note={deltaStatus}>
                <span className="syn-council-mono">{t("Round history")}</span>
                <p>
                  {deltaStatus === "new"
                    ? t("New in R{current} · Not raised in R{previous}", {
                        current: currentRoundNumber,
                        previous: previousRoundNumber,
                      })
                    : t("Persistent from R{previous} to R{current}", {
                        previous: previousRoundNumber,
                        current: currentRoundNumber,
                      })}
                </p>
              </div>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
}

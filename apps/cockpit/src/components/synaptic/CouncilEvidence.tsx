import { ArrowUpRight, ChevronDown, ChevronRight, Columns2, Eye } from "lucide-react";
import { useState, type ReactNode, type RefObject } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import {
  councilSeverityPips,
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  type CouncilCellSeverity,
  type CouncilMatrixCell,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
} from "../../state/councilMatrix.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import { truncatePreview } from "../../state/valueHelpers.ts";

const ICON_SIZE = 13;

export interface CouncilCoordinate {
  readonly seatKey: string | null;
  readonly topicKey: string | null;
}

/** What Observatory, Matrix and Reading Desk all need to show and act on one round. */
export interface CouncilViewContext {
  readonly matrix: CouncilMatrixData;
  readonly inputsByKey: ReadonlyMap<string, CouncilMatrixInput>;
  readonly badgeBySeatKey: ReadonlyMap<string, string>;
  readonly loneBlockerSet: ReadonlySet<string>;
  readonly activeSeatKey: string | null;
  readonly roundDelta: CouncilRoundDelta | null;
  readonly currentRoundNumber: number | null;
  readonly previousRoundNumber: number | null;
  readonly cardRefs: RefObject<Map<string, HTMLElement>>;
  readonly onSelectCoordinate: (coordinate: CouncilCoordinate) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onCompareTopicInRaw?:
    | ((topicKey: string, seatKeys: ReadonlyArray<string>) => void)
    | undefined;
}

export function SeverityPill({ severity }: { readonly severity: CouncilCellSeverity }) {
  const t = useT("council");
  const pips = councilSeverityPips(severity);
  return (
    <span className="syn-sev" data-sev={severity} data-pips={pips}>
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

export function DeltaBadge({
  topicKey,
  roundDelta,
}: {
  readonly topicKey: string;
  readonly roundDelta: CouncilRoundDelta | null;
}) {
  const t = useT("council");
  const status = roundDelta?.statusByTopicKey[topicKey];
  return status === undefined ? null : (
    <span className="syn-council-delta-badge" data-topic-delta={status}>
      {status === "new" ? t("NEW") : t("PERSISTENT")}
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

function wholeLineClassName(line: string): string | null {
  if (/^\+(?!\+\+)/u.test(line)) return "syn-tok-add";
  if (/^-(?!--)/u.test(line)) return "syn-tok-del";
  return /^\s*#/u.test(line) ? "syn-tok-c" : null;
}

function highlightSnippet(code: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let offset = 0;
  for (const line of code.split("\n")) {
    if (offset > 0) nodes.push("\n");
    const lineClass = wholeLineClassName(line);
    if (lineClass !== null) {
      nodes.push(
        <span key={`l${offset}`} className={lineClass}>
          {line}
        </span>,
      );
    } else {
      let cursor = 0;
      for (const match of line.matchAll(SNIPPET_TOKEN_PATTERN)) {
        if (match.index > cursor) nodes.push(line.slice(cursor, match.index));
        nodes.push(
          <span key={`t${offset + match.index}`} className={tokenClassName(match[0])}>
            {match[0]}
          </span>,
        );
        cursor = match.index + match[0].length;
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
  waveRoundByWaveId?: ReadonlyMap<string, number>,
  isMixedWave?: boolean,
): string {
  const base = `S${seat.seatIndex ?? fallbackIndex + 1}`;
  const round = isMixedWave ? waveRoundByWaveId?.get(seat.waveId) : undefined;
  return round === undefined ? base : `R${round}·${base}`;
}

/** Seat title without its `Seat 3 -` prefix or trailing qualifier, for chips and grid heads. */
export function shortSeatTitle(seat: CouncilMatrixSeat, maxChars: number): string {
  const cleaned = seat.title
    .replace(/^Seat\s+\d+\s*[-:·]?\s*/iu, "")
    .replace(/\s+[-·—–]\s+.+$/u, "")
    .trim();
  return truncatePreview(cleaned || seat.title, maxChars) ?? seat.title;
}

export function formatProvenance(row: CouncilMatrixTopicRow, t: Translator): string | null {
  const section =
    row.sectionLabel && row.sectionLabel.toLowerCase() !== row.topicLabel.toLowerCase()
      ? t("from {section}", { section: row.sectionLabel })
      : null;
  return [section, row.fileAnchor].filter(Boolean).join(" · ") || null;
}

export function formatLoneSeverity(severity: CouncilCellSeverity, t: Translator): string {
  switch (severity) {
    case "blocker":
      return t("LONE BLOCKER");
    case "major":
      return t("LONE MAJOR");
    case "risk":
      return t("LONE RISK");
    default:
      return formatCouncilSeverityLabel(severity, t);
  }
}

/** The seat whose evidence best explains the row: its lone escalator, else its highest severity. */
export function bestSeatForRow(
  { matrix, loneBlockerSet }: Pick<CouncilViewContext, "matrix" | "loneBlockerSet">,
  row: CouncilMatrixTopicRow,
): string | null {
  if (row.uniqueEscalationSeatKey !== null) return row.uniqueEscalationSeatKey;
  let best: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const { key } of matrix.seats) {
    const cell = row.cellsBySeatKey[key];
    if (!cell || cell.stance === "silent") continue;
    const isLone = cell.severity === "blocker" && loneBlockerSet.has(key);
    const rank = councilSeverityRank(cell.severity) - (isLone ? 0.5 : 0);
    if (rank < bestRank) {
      bestRank = rank;
      best = key;
    }
  }
  return best ?? matrix.seats[0]?.key ?? null;
}

/** Splits findings into the lanes both boards show; the summary row is never a finding. */
export function partitionRowsBySignal(rows: ReadonlyArray<CouncilMatrixTopicRow>) {
  const findings = rows.filter((row) => row.topicKey !== "bucket:summary");
  return {
    findings,
    converging: findings.filter((row) => row.signalKind === "converging"),
    loneHigh: findings.filter((row) => row.signalKind === "lone_high"),
    lowSignal: findings.filter(
      (row) => row.signalKind !== "converging" && row.signalKind !== "lone_high",
    ),
  };
}

/** Avoids rendering the same opening sentence twice when excerpt starts with cellLabel. */
export function resolveDistinctEvidenceExcerpt(
  cellLabel: string,
  excerpt: string,
): { readonly showLabel: boolean; readonly bodyText: string | null } {
  const label = cellLabel.trim();
  const body = excerpt.trim();
  if (body.length === 0) return { showLabel: label.length > 0, bodyText: null };
  const opening = label.replace(/…$/u, "").trim().toLowerCase();
  const normalizedBody = body.toLowerCase();
  if (label.length > 0 && (normalizedBody === opening || normalizedBody === label.toLowerCase())) {
    return { showLabel: true, bodyText: null };
  }
  const repeats =
    label.length === 0 || (opening.length >= 16 && normalizedBody.startsWith(opening));
  return { showLabel: !repeats, bodyText: body };
}

export function InspectSeatButton({
  context,
  seat,
  topicKey,
}: {
  readonly context: CouncilViewContext;
  readonly seat: CouncilMatrixSeat;
  readonly topicKey: string | null;
}) {
  const t = useT("council");
  const input = context.inputsByKey.get(seat.key);
  if (input === undefined) return null;
  return (
    <button
      type="button"
      className="syn-council-link-btn"
      data-report-seat={seat.subagentId}
      data-council-focus={JSON.stringify(["inspect", seat.subagentId, topicKey ?? ""])}
      aria-label={t("Inspect {title}", { title: seat.title })}
      onClick={(event) => {
        event.stopPropagation();
        context.onSelectCoordinate({ seatKey: seat.key, topicKey });
        context.onInspectSeat(input.agent);
      }}
    >
      <Eye size={ICON_SIZE} aria-hidden="true" />
      {t("Inspect seat")}
    </button>
  );
}

export function RawReportButton({
  context,
  seat,
  topicKey,
}: {
  readonly context: CouncilViewContext;
  readonly seat: CouncilMatrixSeat;
  readonly topicKey: string;
}) {
  const t = useT("council");
  const { onOpenRawReport, onSelectCoordinate } = context;
  if (onOpenRawReport === undefined) return null;
  return (
    <button
      type="button"
      className="syn-council-link-btn"
      data-raw-report-seat={seat.subagentId}
      aria-label={t("Open {seat} report", { seat: seat.title })}
      onClick={(event) => {
        event.stopPropagation();
        onSelectCoordinate({ seatKey: seat.key, topicKey });
        onOpenRawReport(seat, topicKey);
      }}
    >
      <Columns2 size={ICON_SIZE} aria-hidden="true" />
      {t("Raw report")}
    </button>
  );
}

/** Opens every raising seat side by side, or the focused seat when only one raised the topic. */
export function RawColumnsButton({
  context,
  row,
}: {
  readonly context: CouncilViewContext;
  readonly row: CouncilMatrixTopicRow;
}) {
  const t = useT("council");
  const { matrix, activeSeatKey, onCompareTopicInRaw, onOpenRawReport } = context;
  const raised = partitionEvidence(context, row).raised.map(({ seat }) => seat);
  const target =
    matrix.seats.find((seat) => seat.key === activeSeatKey) ??
    matrix.seats.find((seat) => seat.key === bestSeatForRow(context, row));
  const compares = onCompareTopicInRaw !== undefined && raised.length >= 2;
  if (!compares && (onOpenRawReport === undefined || target === undefined)) return null;
  return (
    <button
      type="button"
      className="syn-council-link-btn"
      data-open-raw-columns="true"
      onClick={() => {
        if (compares) {
          onCompareTopicInRaw(
            row.topicKey,
            raised.map((seat) => seat.key),
          );
        } else {
          onOpenRawReport?.(target!, row.topicKey);
        }
      }}
    >
      <Columns2 size={ICON_SIZE} aria-hidden="true" />
      {compares
        ? t("Compare {count} seats in Raw Columns", { count: raised.length })
        : t("Open in Raw Columns")}
      <ArrowUpRight size={12} aria-hidden="true" />
    </button>
  );
}

/** One-line seat entry for seats without a finding: silent, unreported, or an empty round. */
export function CouncilSeatRow({
  context,
  seat,
  topicKey,
  cell,
}: {
  readonly context: CouncilViewContext;
  readonly seat: CouncilMatrixSeat;
  readonly topicKey: string | null;
  readonly cell?: CouncilMatrixCell | undefined;
}) {
  const t = useT("council");
  return (
    <li
      className="syn-council-silent-row"
      style={seatColorStyle(seat.providerColorVar)}
      data-evidence-seat-key={seat.key}
      data-evidence-stance={cell?.stance}
      data-report-state={seat.reportState}
      data-focused-passage={context.activeSeatKey === seat.key ? "true" : undefined}
    >
      <span className="syn-council-dot" aria-hidden="true" />
      <span className="syn-council-seat-num">{context.badgeBySeatKey.get(seat.key)}</span>
      <span className="syn-council-silent-title">{seat.title}</span>
      {cell && topicKey !== null ? (
        <span className="syn-council-silent-status syn-council-mono">
          {formatCouncilCellLabel(cell, topicKey, t)}
        </span>
      ) : null}
      <InspectSeatButton context={context} seat={seat} topicKey={topicKey} />
    </li>
  );
}

interface EvidenceEntry {
  readonly seat: CouncilMatrixSeat;
  readonly cell: CouncilMatrixCell;
}

function partitionEvidence(
  { matrix, loneBlockerSet }: CouncilViewContext,
  row: CouncilMatrixTopicRow,
) {
  const entries = matrix.seats.flatMap((seat): ReadonlyArray<EvidenceEntry> => {
    const cell = row.cellsBySeatKey[seat.key];
    return cell === undefined ? [] : [{ seat, cell }];
  });
  const ready = entries.filter(({ seat }) => seat.reportState === "ready");
  return {
    raised: ready
      .filter(({ cell }) => cell.stance === "raised")
      .toSorted(
        (left, right) =>
          councilSeverityRank(left.cell.severity) - councilSeverityRank(right.cell.severity) ||
          Number(loneBlockerSet.has(right.seat.key)) - Number(loneBlockerSet.has(left.seat.key)),
      ),
    passed: ready.filter(({ cell }) => cell.stance === "explicit_pass"),
    silent: ready.filter(({ cell }) => cell.stance === "silent"),
    unavailable: entries.filter(({ seat }) => seat.reportState !== "ready"),
  };
}

function EvidenceCard({
  context,
  row,
  entry: { seat, cell },
}: {
  readonly context: CouncilViewContext;
  readonly row: CouncilMatrixTopicRow;
  readonly entry: EvidenceEntry;
}) {
  const t = useT("council");
  const isFocused = context.activeSeatKey === seat.key;
  const isLoneBlocker = cell.severity === "blocker" && context.loneBlockerSet.has(seat.key);
  const cellLabel = formatCouncilCellLabel(cell, row.topicKey, t);
  const { showLabel, bodyText } = resolveDistinctEvidenceExcerpt(cellLabel, cell.excerpt);
  const select = () => context.onSelectCoordinate({ seatKey: seat.key, topicKey: row.topicKey });
  return (
    <article
      ref={(node) => {
        if (node) context.cardRefs.current.set(seat.key, node);
        else context.cardRefs.current.delete(seat.key);
      }}
      className="syn-council-evidence"
      style={seatColorStyle(seat.providerColorVar)}
      data-evidence-seat-key={seat.key}
      data-evidence-stance={cell.stance}
      data-focused-passage={isFocused ? "true" : undefined}
      data-lone-blocker={isLoneBlocker ? "true" : undefined}
      aria-label={t("{seat} on {topic}", {
        seat: seat.title,
        topic: formatCouncilTopicLabel(row.topicKey, row.topicLabel, t),
      })}
      onClick={select}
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
            select();
          }}
        >
          <span className="syn-council-dot" aria-hidden="true" />
          <span className="syn-council-seat-num">{context.badgeBySeatKey.get(seat.key)}</span>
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
          <InspectSeatButton context={context} seat={seat} topicKey={row.topicKey} />
          <RawReportButton context={context} seat={seat} topicKey={row.topicKey} />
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
}

function EvidenceSection({
  kind,
  label,
  count,
  children,
}: {
  readonly kind: "raised" | "explicit_pass" | "unavailable";
  readonly label: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section
      aria-label={label}
      data-reading-desk-section={kind}
      className={`syn-council-desk-section${kind === "explicit_pass" ? " syn-council-desk-pass" : ""}`}
    >
      <div className="syn-council-desk-section-head syn-council-mono">
        <span>{label}</span>
        <span className="syn-council-desk-count">{count}</span>
      </div>
      {children}
    </section>
  );
}

/** All evidence for one topic, shared by the Reading Desk and the Matrix's inline tray. */
export function TopicEvidence({
  context,
  row,
}: {
  readonly context: CouncilViewContext;
  readonly row: CouncilMatrixTopicRow;
}) {
  const t = useT("council");
  const [silentOpen, setSilentOpen] = useState(false);
  const { raised, passed, silent, unavailable } = partitionEvidence(context, row);
  const { roundDelta, currentRoundNumber, previousRoundNumber } = context;
  const delta = roundDelta?.statusByTopicKey[row.topicKey];
  const renderCards = (entries: ReadonlyArray<EvidenceEntry>) => (
    <div className="syn-council-desk-cards">
      {entries.map((entry) => (
        <EvidenceCard key={entry.seat.key} context={context} row={row} entry={entry} />
      ))}
    </div>
  );
  const renderRows = (entries: ReadonlyArray<EvidenceEntry>) =>
    entries.map(({ seat, cell }) => (
      <CouncilSeatRow
        key={seat.key}
        context={context}
        seat={seat}
        cell={cell}
        topicKey={row.topicKey}
      />
    ));
  const Chevron = silentOpen ? ChevronDown : ChevronRight;

  return (
    <>
      <EvidenceSection kind="raised" label={t("Objections & findings")} count={raised.length}>
        {renderCards(raised)}
      </EvidenceSection>
      <EvidenceSection kind="explicit_pass" label={t("Explicit clearances")} count={passed.length}>
        {renderCards(passed)}
      </EvidenceSection>

      {silent.length > 0 ? (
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
            onClick={() => setSilentOpen(!silentOpen)}
          >
            <Chevron size={ICON_SIZE} aria-hidden="true" />
            <span className="syn-council-silent-label">
              {silent.length === 1
                ? t("{count} seat did not raise this topic (SILENT ≠ PASS)", { count: 1 })
                : t("{count} seats did not raise this topic (SILENT ≠ PASS)", {
                    count: silent.length,
                  })}
            </span>
          </button>
          {silentOpen ? (
            <ul className="syn-council-silent-list" data-silent-seats-list="true">
              {renderRows(silent)}
            </ul>
          ) : null}
        </section>
      ) : null}

      <EvidenceSection kind="unavailable" label={t("Not reported")} count={unavailable.length}>
        <ul className="syn-council-silent-list" data-unavailable-seats-list="true">
          {renderRows(unavailable)}
        </ul>
      </EvidenceSection>

      {delta !== undefined && currentRoundNumber !== null && previousRoundNumber !== null ? (
        <div className="syn-council-round-note" data-reading-desk-round-note={delta}>
          <span className="syn-council-mono">{t("Round history")}</span>
          <p>
            {delta === "new"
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
  );
}

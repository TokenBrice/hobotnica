import { ArrowDownToLine, Check, Columns2, Waves, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { useT, type Translator } from "../../i18n/index.ts";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  type CouncilMatrixInput,
  buildCouncilConsensusRadar,
  buildCouncilMatrix,
  buildPickedSynthesisDigest,
  buildRemediationWaveDirective,
  COUNCIL_PICKS_TOUCHED_KEY,
  councilSeverityPips,
  formatCouncilCellLabel,
  formatCouncilSeatBandLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  indexCouncilFindings,
  isPickableCell,
  readPersistedCouncilPicks,
  selectCappedCouncilSeatKeys,
  selectCouncilBlockerTargets,
  selectDefaultCouncilRow,
  selectDefaultSynthesisPicks,
  type CouncilBlockerTarget,
  type CouncilCellSeverity,
  type CouncilMatrixData,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilPickedFinding,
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
  type SavedCouncilPassage,
  type SavedCouncilPickMeta,
  type SeatResultVersion,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { parseWorkspaceDiffStat } from "../../state/neuralTape.ts";
import {
  CouncilChangeNotices,
  CouncilDraftHandoffPreview,
  CouncilOverviewBar,
  CouncilStateGlyph,
  type CouncilOverviewMarkSeat,
  type CouncilVisualStateKind,
} from "./CouncilHandoffParts.tsx";
import { DiffTapeBar } from "./SynapticMeters.tsx";

export type CouncilVerdictMatrixSeatInput = CouncilMatrixInput;

export interface CouncilVerdictMatrixProps {
  readonly threadId: string;
  readonly threadTitle?: string | null | undefined;
  readonly seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>;
  readonly scopeKey?: string | null | undefined;
  readonly sourceLabel?: string | null | undefined;
  readonly seatVersionsByKey?: ReadonlyMap<string, SeatResultVersion> | undefined;
  readonly externalChangeNotices?: ReadonlyArray<CouncilReportChangeNotice> | undefined;
  readonly onDismissExternalNotices?: (() => void) | undefined;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onInsertDigest: (markdown: string) => void;
  readonly onSwitchToRawColumns?: (() => void) | undefined;
}

type SeatPillTone = "approve" | "block" | "failed" | "approval" | "changes" | "working" | "neutral";
type SeatReportState = "working" | "missing" | "ready";

const SEAT_STRIP_CAP = 16;
const EVIDENCE_SEAT_CAP = 12;

function seatReportState(input: CouncilVerdictMatrixSeatInput | undefined): SeatReportState {
  if (input === undefined) return "missing";
  if (input.agent.isActive || input.isLoading) return "working";
  return input.reportMarkdown.trim().length === 0 && input.structuredResult === null
    ? "missing"
    : "ready";
}

function visualStateOfSeat(seat: CouncilMatrixSeat): CouncilVisualStateKind {
  if (seat.exceptionKind === "approval") return "approval";
  if (seat.exceptionKind === "failed") return "failed";
  if (seat.exceptionKind === "blocking") return "blocking";
  if (seat.reportState === "pending" || seat.reportState === "missing") return "pending";
  return "completed";
}

const ICON_SIZE = 14;
// Consensus arc radar geometry (viewBox 160x86, hub at the bottom center).
const RADAR_CX = 80;
const RADAR_CY = 78;
const RADAR_OUTER_R = 58;
const RADAR_LED_R = 45;
const RADAR_SPIKE_R = 64;
const BAND_COLOR = {
  approve: "var(--status-success)",
  changes: "var(--status-needs-you)",
  block: "var(--status-failed)",
  pending: "var(--ink-faint)",
} as const;

function polar(radius: number, fraction: number): { readonly x: number; readonly y: number } {
  const theta = Math.PI * (1 - fraction);
  return {
    x: Math.round((RADAR_CX + radius * Math.cos(theta)) * 100) / 100,
    y: Math.round((RADAR_CY - radius * Math.sin(theta)) * 100) / 100,
  };
}

/** Clockwise arc over the top between two sweep fractions, trimmed by `gapPx` at each end. */
function radarArcPath(radius: number, start: number, end: number, gapPx: number): string {
  const trim = gapPx / (Math.PI * radius);
  const from = Math.min(start + trim, (start + end) / 2);
  const to = Math.max(end - trim, (start + end) / 2);
  const a = polar(radius, from);
  const b = polar(radius, to);
  return `M ${a.x} ${a.y} A ${radius} ${radius} 0 0 1 ${b.x} ${b.y}`;
}

function seatColorStyle(colorVar: string): CSSProperties {
  return { "--syn-seat-color": colorVar } as CSSProperties;
}

function resolveSeatPill(
  seat: CouncilMatrixSeat,
  input: CouncilVerdictMatrixSeatInput | undefined,
  t: Translator,
): {
  readonly label: string;
  readonly tone: SeatPillTone;
  readonly glyph: CouncilVisualStateKind | null;
} {
  if (seat.exceptionKind === "approval") {
    return { label: t("NEEDS APPROVAL"), tone: "approval", glyph: "approval" };
  }
  if (seat.attentionLabel)
    return { label: t(seat.attentionLabel), tone: "approval", glyph: "pending" };
  if (input?.agent.isFailed) {
    return { label: t("FAILED RUN"), tone: "failed", glyph: "failed" };
  }
  if (input?.agent.isActive || input?.isLoading) {
    return { label: t("WORKING"), tone: "working", glyph: "pending" };
  }
  const { verdict } = seat;
  switch (verdict.kind) {
    case "block":
      return {
        label:
          verdict.blockersCount > 0
            ? t("BLOCK ({count})", { count: verdict.blockersCount })
            : t("BLOCK"),
        tone: "block",
        glyph: "blocking",
      };
    case "changes":
      return { label: t("CHANGES"), tone: "changes", glyph: null };
    case "warning":
      return { label: t("WARNING"), tone: "changes", glyph: null };
    case "approve":
      return { label: t("APPROVE"), tone: "approve", glyph: "completed" };
    case "neutral":
      return {
        label: input?.agent.isStopped ? t("STOPPED") : t("DONE"),
        tone: "neutral",
        glyph: null,
      };
  }
}

function SeverityPill({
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

function SeatVerdictCard({
  seat,
  input,
  focused,
  onInspectSeat,
}: {
  readonly seat: CouncilMatrixSeat;
  readonly input: CouncilVerdictMatrixSeatInput | undefined;
  readonly focused: boolean;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("council");
  const pill = resolveSeatPill(seat, input, t);
  const report = seatReportState(input);
  const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
  const workspace = input?.agent.workspace?.status === "ready" ? input.agent.workspace : null;
  const diffStat = workspace === null ? null : parseWorkspaceDiffStat(workspace.diffStat);
  const meta = [
    seat.modelLabel,
    seat.tokenCount === null
      ? null
      : t("{tokens} tok", { tokens: formatCompactTokens(seat.tokenCount) }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      type="button"
      className="syn-council-seat-card"
      style={seatColorStyle(seat.providerColorVar)}
      data-provider={seat.providerKey}
      data-seat-key={seat.key}
      data-council-focus={JSON.stringify(["card", seat.subagentId])}
      data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
      data-seat-state={visualStateOfSeat(seat)}
      data-focused-seat={focused ? "true" : undefined}
      data-report={report}
      title={t("Inspect {title}", { title: seat.title })}
      onClick={() => {
        if (input) onInspectSeat(input.agent);
      }}
    >
      <span className="syn-council-seat-head">
        {seatBadge !== null ? (
          <span className="syn-council-seat-num" data-seat-index-badge={String(seat.seatIndex)}>
            {seatBadge}
          </span>
        ) : null}
        <span className="syn-council-seat-title">{seat.title}</span>
      </span>
      <span className="syn-council-seat-meta">{meta || seat.providerKey}</span>
      <span className="syn-council-seat-foot">
        <span className="syn-council-verdict" data-tone={pill.tone} data-seat-state={pill.glyph}>
          {pill.glyph !== null ? <CouncilStateGlyph kind={pill.glyph} /> : null}
          {pill.label}
        </span>
        {report === "missing" ? (
          <span className="syn-council-report-missing">{t("No report yet")}</span>
        ) : null}
        {workspace !== null && (diffStat !== null || workspace.commitCount > 0) ? (
          <DiffTapeBar
            stat={diffStat}
            commitCount={workspace.commitCount}
            dirtyFileCount={workspace.dirtyFileCount}
            className="syn-council-seat-diff"
          />
        ) : null}
      </span>
    </button>
  );
}

/** Who is in scope and which reports are still unresolved or missing, before any evidence. */
function SeatScope({
  threadTitle,
  seats,
  divergenceCount,
}: {
  readonly threadTitle: string | null | undefined;
  readonly seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>;
  readonly divergenceCount: number;
}) {
  const t = useT("council");
  const states = seats.map(seatReportState);
  const count = (state: SeatReportState) => states.filter((value) => value === state).length;
  const working = count("working");
  const missing = count("missing");
  const facts: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly tone?: string;
  }> = [
    {
      key: "seats",
      text:
        seats.length === 1
          ? t("{count} seat", { count: seats.length })
          : t("{count} seats", { count: seats.length }),
    },
    { key: "reported", text: t("{count} reported", { count: count("ready") }), tone: "done" },
    ...(working > 0
      ? [{ key: "working", text: t("{count} working", { count: working }), tone: "working" }]
      : []),
    ...(missing > 0
      ? [{ key: "missing", text: t("{count} no report", { count: missing }), tone: "attention" }]
      : []),
    ...(divergenceCount > 0
      ? [
          {
            key: "divergent",
            text:
              divergenceCount === 1
                ? t("{count} unresolved topic", { count: divergenceCount })
                : t("{count} unresolved topics", { count: divergenceCount }),
            tone: "attention",
          },
        ]
      : []),
  ];
  return (
    <div className="syn-council-scope" role="group" aria-label={t("Seat scope")}>
      <span className="syn-council-mono syn-council-scope-label">{t("Scope")}</span>
      <span className="syn-council-scope-thread">{threadTitle ?? t("This thread")}</span>
      <ul className="syn-council-scope-facts">
        {facts.map((fact) => (
          <li key={fact.key} data-scope-fact={fact.key} data-tone={fact.tone}>
            {fact.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ConsensusGauge({
  matrix,
  pendingSeatKeys,
}: {
  readonly matrix: CouncilMatrixData;
  readonly pendingSeatKeys: ReadonlySet<string>;
}) {
  const t = useT("council");
  const percent = matrix.alignedPercent;
  const radar = buildCouncilConsensusRadar(matrix, pendingSeatKeys);
  const blockerDivergence = matrix.rows.filter(
    (row) => row.hasDivergence && row.highestSeverity === "blocker",
  ).length;
  const caption =
    blockerDivergence > 0
      ? t("{count} BLOCKER DIVERGENCE", { count: blockerDivergence })
      : matrix.divergenceCount > 0
        ? matrix.divergenceCount === 1
          ? t("{count} DIVERGENT TOPIC", { count: matrix.divergenceCount })
          : t("{count} DIVERGENT TOPICS", { count: matrix.divergenceCount })
        : t("FULL CONSENSUS");
  const cellSpan = 1 / radar.totalCells;
  return (
    <div
      className="syn-council-gauge syn-surface hud-chamfer-sm"
      data-split={matrix.splitVerdict ? "true" : "false"}
    >
      <svg
        viewBox="0 0 160 86"
        width={160}
        height={86}
        role="img"
        aria-label={t("Consensus {percent}% aligned", { percent })}
        data-consensus-radar=""
      >
        <path
          className="syn-council-radar-track"
          d={radarArcPath(RADAR_OUTER_R, 0, 1, 0)}
          strokeWidth={9}
        />
        <g data-radar-arcs="">
          {radar.arcs.map((arc) => (
            <g key={arc.seatKey} data-radar-arc={arc.seatKey} data-band={arc.band}>
              <title>{`${arc.title} · ${formatCouncilSeatBandLabel(arc.band, t)}`}</title>
              <path
                d={radarArcPath(RADAR_OUTER_R, arc.startFraction, arc.endFraction, 1)}
                fill="none"
                stroke="currentColor"
                strokeWidth={7}
                className="syn-council-radar-arc"
                style={{ color: arc.providerColorVar }}
              />
              <path
                d={radarArcPath(RADAR_OUTER_R - 6.5, arc.startFraction, arc.endFraction, 1)}
                fill="none"
                stroke={BAND_COLOR[arc.band]}
                strokeWidth={1.5}
              />
            </g>
          ))}
        </g>
        <g data-radar-leds={radar.litCells}>
          {Array.from({ length: radar.totalCells }, (_, index) => (
            <path
              key={index}
              data-lit={index < radar.litCells ? "true" : "false"}
              d={radarArcPath(RADAR_LED_R, index * cellSpan, (index + 1) * cellSpan, 0.9)}
              className="syn-council-radar-led"
              strokeWidth={5}
            />
          ))}
        </g>
        <g data-radar-spikes={radar.spikes.length}>
          {radar.spikes.map((spike) => {
            const tip = polar(RADAR_SPIKE_R + 3 + 9 * spike.weight, spike.fraction);
            const left = polar(RADAR_SPIKE_R, spike.fraction - 0.012);
            const right = polar(RADAR_SPIKE_R, spike.fraction + 0.012);
            return (
              <polygon
                key={spike.topicKey}
                data-radar-spike={spike.tone}
                points={`${left.x},${left.y} ${tip.x},${tip.y} ${right.x},${right.y}`}
                fill={spike.tone === "blocker" ? "var(--status-failed)" : "var(--status-needs-you)"}
              >
                <title>{formatCouncilTopicLabel(spike.topicKey, spike.topicLabel, t)}</title>
              </polygon>
            );
          })}
        </g>
        <text className="syn-council-gauge-pct" x={RADAR_CX} y={RADAR_CY - 6} textAnchor="middle">
          {`${percent}%`}
        </text>
      </svg>
      <div className="syn-council-gauge-copy">
        <span className="syn-council-mono">
          {t("{percent}% ALIGNED · {caption}", { percent, caption })}
        </span>
        {matrix.splitVerdict ? (
          <span className="syn-council-mono syn-council-split-badge">{t("SPLIT VERDICT")}</span>
        ) : null}
      </div>
    </div>
  );
}

function AlignmentMatrix({
  matrix,
  visibleSeats,
  selectedKey,
  scrollRef,
  onScroll,
  onSelect,
}: {
  readonly matrix: CouncilMatrixData;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly selectedKey: string | null;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly onScroll: (scrollTop: number) => void;
  readonly onSelect: (topicKey: string) => void;
}) {
  const t = useT("council");
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, visibleSeats.length)),
  } as CSSProperties;
  return (
    <section
      aria-label={t("Alignment matrix")}
      className="syn-council-panel syn-council-matrix syn-surface"
    >
      <div className="syn-council-panel-head syn-council-mono">
        <span>{t("Alignment matrix")}</span>
        <span>
          {matrix.rows.length === 1
            ? t("· {count} topic", { count: matrix.rows.length })
            : t("· {count} topics", { count: matrix.rows.length })}
        </span>
      </div>
      <div
        ref={scrollRef}
        className="syn-council-matrix-scroll"
        style={gridStyle}
        onScroll={(event) => onScroll(event.currentTarget.scrollTop)}
      >
        <div className="syn-council-matrix-row syn-council-matrix-head syn-council-mono">
          <span>{t("Topic")}</span>
          {visibleSeats.map((seat) => {
            const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
            return (
              <span
                key={seat.key}
                className="syn-council-head-seat"
                title={seat.title}
                style={seatColorStyle(seat.providerColorVar)}
                data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
              >
                <span className="syn-council-dot" aria-hidden="true" />
                {seatBadge !== null ? (
                  <span className="syn-council-seat-num">{seatBadge}</span>
                ) : null}
                <span>{seat.title}</span>
              </span>
            );
          })}
        </div>
        {matrix.rows.length === 0 ? (
          <p className="syn-council-empty">{t("No findings to align yet.")}</p>
        ) : (
          matrix.rows.map((row) => (
            <button
              key={row.topicKey}
              type="button"
              className="syn-council-matrix-row"
              aria-pressed={row.topicKey === selectedKey}
              data-topic-key={row.topicKey}
              data-divergent={row.hasDivergence ? "true" : "false"}
              data-severity={row.highestSeverity}
              onClick={() => onSelect(row.topicKey)}
            >
              <span className="syn-council-topic">
                {row.hasDivergence ? (
                  <span
                    className="syn-council-divergence"
                    title={t("Seats diverge on this topic")}
                  />
                ) : null}
                <span>{formatCouncilTopicLabel(row.topicKey, row.topicLabel, t)}</span>
              </span>
              {visibleSeats.map((seat) => {
                const cell = row.cellsBySeatKey[seat.key];
                return (
                  <SeverityPill
                    key={seat.key}
                    severity={cell?.severity ?? "na"}
                    title={
                      cell
                        ? `${seat.title}: ${formatCouncilCellLabel(cell, row.topicKey, t)}`
                        : undefined
                    }
                  />
                );
              })}
            </button>
          ))
        )}
      </div>
    </section>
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

function EvidenceDrawer({
  row,
  seats,
  focusedSeatKey,
  inputsByKey,
  pickedIds,
  showAllEvidence,
  onToggleShowAllEvidence,
  scrollRef,
  cardRefs,
  onScroll,
  onFocusPassage,
  onTogglePick,
  onInspectSeat,
}: {
  readonly row: CouncilMatrixTopicRow | null;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly focusedSeatKey: string | null;
  readonly inputsByKey: ReadonlyMap<string, CouncilVerdictMatrixSeatInput>;
  readonly pickedIds: ReadonlySet<string>;
  readonly showAllEvidence: boolean;
  readonly onToggleShowAllEvidence: () => void;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly cardRefs: React.MutableRefObject<Map<string, HTMLElement>>;
  readonly onScroll: (scrollTop: number) => void;
  readonly onFocusPassage: (seat: CouncilMatrixSeat) => void;
  readonly onTogglePick: (findingId: string) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("council");
  const displayTopic = row ? formatCouncilTopicLabel(row.topicKey, row.topicLabel, t) : null;
  const displayedSeats = useMemo(() => {
    if (row === null) return [];
    if (seats.length <= EVIDENCE_SEAT_CAP || showAllEvidence) return seats;
    const findings = seats.filter((seat) => {
      const cell = row.cellsBySeatKey[seat.key];
      return cell !== undefined && cell.severity !== "na" && cell.severity !== "pass";
    });
    const visible = new Set(
      selectCappedCouncilSeatKeys(
        seats,
        EVIDENCE_SEAT_CAP,
        focusedSeatKey,
        findings.map((seat) => seat.key),
      ),
    );
    return seats.filter((seat) => visible.has(seat.key));
  }, [focusedSeatKey, row, seats, showAllEvidence]);
  const hiddenCount = row === null ? 0 : Math.max(0, seats.length - displayedSeats.length);

  return (
    <section
      aria-label={t("Evidence and divergence")}
      className="syn-council-panel syn-council-drawer syn-surface-rim"
    >
      <div className="syn-council-panel-head syn-council-mono">
        <span>{t("Evidence")}</span>
        {row ? (
          <>
            <span className="syn-council-drawer-title">{displayTopic}</span>
            <SeverityPill severity={row.highestSeverity} />
            {row.hasDivergence ? (
              <span className="syn-council-split-badge">{t("DIVERGENT")}</span>
            ) : (
              <span>{t("ALIGNED")}</span>
            )}
          </>
        ) : null}
        {row !== null &&
        (hiddenCount > 0 || (seats.length > EVIDENCE_SEAT_CAP && showAllEvidence)) ? (
          <button
            type="button"
            className="syn-council-link-btn syn-council-head-toggle"
            data-council-expand-evidence="true"
            onClick={onToggleShowAllEvidence}
          >
            {showAllEvidence
              ? t("Show findings only")
              : t("Show all {count} seats", { count: seats.length })}
          </button>
        ) : null}
      </div>
      {row === null ? (
        <p className="syn-council-empty">{t("Select a topic to compare seat evidence.")}</p>
      ) : (
        <div
          ref={scrollRef}
          className="syn-council-evidence-grid"
          onScroll={(event) => onScroll(event.currentTarget.scrollTop)}
        >
          {displayedSeats.map((seat) => {
            const cell = row.cellsBySeatKey[seat.key];
            if (!cell) return null;
            const isPicked = pickedIds.has(cell.findingId);
            const isFocused = focusedSeatKey === seat.key;
            const input = inputsByKey.get(seat.key);
            const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
            return (
              <article
                key={seat.key}
                ref={(node) => {
                  if (node) cardRefs.current.set(seat.key, node);
                  else cardRefs.current.delete(seat.key);
                }}
                className="syn-council-evidence"
                style={seatColorStyle(seat.providerColorVar)}
                data-evidence-seat-key={seat.key}
                data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
                data-focused-passage={isFocused ? "true" : undefined}
                aria-label={t("{seat} on {topic}", {
                  seat: seat.title,
                  topic: displayTopic ?? row.topicLabel,
                })}
                onClick={() => onFocusPassage(seat)}
              >
                <div className="syn-council-evidence-head">
                  <span className="syn-council-dot" aria-hidden="true" />
                  {seatBadge !== null ? (
                    <span className="syn-council-seat-num">{seatBadge}</span>
                  ) : null}
                  <span className="syn-council-evidence-title" title={seat.title}>
                    {seat.title}
                  </span>
                  <SeverityPill severity={cell.severity} />
                </div>
                <div className="syn-council-evidence-source">
                  <span>
                    {t("Source · {source}", { source: seat.modelLabel ?? seat.providerKey })}
                  </span>
                  {input ? (
                    <button
                      type="button"
                      className="syn-council-link-btn"
                      data-report-seat={seat.subagentId}
                      aria-label={t("Open {seat} report", { seat: seat.title })}
                      onClick={(event) => {
                        event.stopPropagation();
                        onFocusPassage(seat);
                        onInspectSeat(input.agent);
                      }}
                    >
                      {t("Open report")}
                    </button>
                  ) : null}
                </div>
                <p className="syn-council-evidence-label">
                  {formatCouncilCellLabel(cell, row.topicKey, t)}
                </p>
                {cell.excerpt.length > 0 && cell.excerpt !== cell.label ? (
                  <p className="syn-council-evidence-text">{cell.excerpt}</p>
                ) : null}
                {cell.codeSnippet ? (
                  <pre className="syn-council-code">
                    <code>{highlightSnippet(cell.codeSnippet)}</code>
                  </pre>
                ) : null}
                {isPickableCell(cell) ? (
                  <button
                    type="button"
                    className="syn-council-add"
                    data-council-focus={JSON.stringify(["pick", seat.subagentId, row.topicKey])}
                    data-council-task={seat.subagentId}
                    aria-pressed={isPicked}
                    onClick={(event) => {
                      event.stopPropagation();
                      onFocusPassage(seat);
                      onTogglePick(cell.findingId);
                    }}
                  >
                    {isPicked ? (
                      <>
                        <Check size={ICON_SIZE} aria-hidden="true" />
                        {t("Added")}
                      </>
                    ) : (
                      t("+ Add to Synthesis")
                    )}
                  </button>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

const FUNNEL_W = 44;
const FUNNEL_H = 34;
const FUNNEL_CORE = { x: 35, y: 17 } as const;
const FUNNEL_CORE_CELLS = 6;

/** One provider fiber per seat represented in the picks, converging into a segmented core. */
function SynthesisFunnel({
  picks,
  seats,
}: {
  readonly picks: ReadonlyArray<CouncilPickedFinding>;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
}) {
  const pickedSeatKeys = new Set(picks.map((pick) => pick.seatKey));
  const sources = seats.filter((seat) => pickedSeatKeys.has(seat.key));
  const lit = Math.min(FUNNEL_CORE_CELLS, picks.length);
  const span = (2 * Math.PI) / FUNNEL_CORE_CELLS;
  const cell = (index: number) => {
    const from = index * span - Math.PI / 2 + 0.18;
    const to = (index + 1) * span - Math.PI / 2 - 0.18;
    const r = 5;
    const p = (angle: number) =>
      `${Math.round((FUNNEL_CORE.x + r * Math.cos(angle)) * 100) / 100} ${Math.round((FUNNEL_CORE.y + r * Math.sin(angle)) * 100) / 100}`;
    return `M ${p(from)} A ${r} ${r} 0 0 1 ${p(to)}`;
  };
  return (
    <svg
      className="syn-council-funnel"
      viewBox={`0 0 ${FUNNEL_W} ${FUNNEL_H}`}
      width={FUNNEL_W}
      height={FUNNEL_H}
      aria-hidden="true"
      focusable="false"
      data-funnel-seats={sources.length}
    >
      {sources.length === 0 ? (
        <path
          d={`M 1 ${FUNNEL_CORE.y} L ${FUNNEL_CORE.x - 7} ${FUNNEL_CORE.y}`}
          className="syn-council-funnel-idle"
        />
      ) : (
        sources.map((seat, index) => {
          const y =
            sources.length === 1
              ? FUNNEL_CORE.y
              : 3 + (index * (FUNNEL_H - 6)) / (sources.length - 1);
          return (
            <path
              key={seat.key}
              data-funnel-fiber={seat.key}
              d={`M 1 ${Math.round(y * 100) / 100} C 14 ${Math.round(y * 100) / 100}, 18 ${FUNNEL_CORE.y}, ${FUNNEL_CORE.x - 7} ${FUNNEL_CORE.y}`}
              stroke="currentColor"
              className="syn-council-funnel-fiber"
              style={{ color: seat.providerColorVar }}
            />
          );
        })
      )}
      <g data-funnel-core={lit}>
        {Array.from({ length: FUNNEL_CORE_CELLS }, (_, index) => (
          <path
            key={index}
            d={cell(index)}
            data-lit={index < lit ? "true" : "false"}
            className="syn-council-funnel-cell"
          />
        ))}
      </g>
      <circle cx={FUNNEL_CORE.x} cy={FUNNEL_CORE.y} r={1.8} className="syn-council-funnel-hub" />
    </svg>
  );
}

function SynthesisBuffer({
  threadId,
  picks,
  seats,
  threadTitle,
  paneNumber,
  sourceLabel,
  existingDraftText,
  isAutoPicked,
  digest,
  remediationDirective,
  pendingHandoff,
  onRequestHandoff,
  onConfirmHandoff,
  onCancelHandoff,
  onRemove,
  onClear,
}: {
  readonly threadId: string;
  readonly picks: ReadonlyArray<CouncilPickedFinding>;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly threadTitle: string | null | undefined;
  readonly paneNumber: number | null;
  readonly sourceLabel: string;
  readonly existingDraftText: string;
  readonly isAutoPicked: boolean;
  readonly digest: string;
  readonly remediationDirective: string;
  readonly pendingHandoff: "digest" | "remediation" | null;
  readonly onRequestHandoff: (kind: "digest" | "remediation") => void;
  readonly onConfirmHandoff: () => void;
  readonly onCancelHandoff: () => void;
  readonly onRemove: (findingId: string) => void;
  readonly onClear: () => void;
}) {
  const t = useT("council");
  const hasPicks = picks.length > 0;
  return (
    <aside
      aria-label={t("Synthesis buffer")}
      className="syn-council-panel syn-council-buffer syn-surface-brand"
    >
      <div className="syn-council-panel-head syn-council-buffer-head syn-council-mono">
        <SynthesisFunnel picks={picks} seats={seats} />
        <span>
          {picks.length === 1
            ? t("SYNTHESIS BUFFER · {count} PICKED FINDING", { count: picks.length })
            : t("SYNTHESIS BUFFER · {count} PICKED FINDINGS", { count: picks.length })}
        </span>
      </div>
      <div className="syn-council-auto">
        <span>
          {isAutoPicked && hasPicks
            ? t("Auto-picked top blockers and majors")
            : t("Your picked findings")}
        </span>
        <button
          type="button"
          className="syn-council-link-btn"
          disabled={!hasPicks}
          onClick={onClear}
        >
          {t("Clear")}
        </button>
      </div>
      <ul className="syn-council-buffer-list" aria-label={t("Picked findings")}>
        {hasPicks ? (
          picks.map((pick) => {
            const topicKey = pick.id.startsWith(`${pick.seatKey}::`)
              ? pick.id.slice(pick.seatKey.length + 2)
              : "";
            const displayTopic = formatCouncilTopicLabel(topicKey, pick.topicLabel, t);
            const seatBadge = formatSeatIdentityBadge(pick.seatIndex ?? null, t);
            return (
              <li
                key={pick.id}
                className="syn-council-pick"
                style={seatColorStyle(pick.providerColorVar)}
              >
                <span className="syn-council-pick-rail" aria-hidden="true" />
                <div className="syn-council-pick-body">
                  <div className="syn-council-pick-meta">
                    <SeverityPill severity={pick.severity} />
                    {seatBadge !== null ? (
                      <span className="syn-council-seat-num">{seatBadge}</span>
                    ) : null}
                    <span>{`${displayTopic} · ${pick.seatTitle}`}</span>
                  </div>
                  <p className="syn-council-pick-summary">{pick.summary}</p>
                </div>
                <button
                  type="button"
                  className="syn-council-icon-btn"
                  aria-label={t("Remove {topic} from {seat}", {
                    topic: displayTopic,
                    seat: pick.seatTitle,
                  })}
                  onClick={() => onRemove(pick.id)}
                >
                  <X size={ICON_SIZE} aria-hidden="true" />
                </button>
              </li>
            );
          })
        ) : (
          <li className="syn-council-empty">{t("Add findings from the evidence drawer.")}</li>
        )}
      </ul>
      <div className="syn-council-preview-label syn-council-mono">
        {t("Generated digest preview")}
      </div>
      <pre className="syn-council-preview" aria-label={t("Generated digest preview")}>
        {digest}
      </pre>
      <div className="syn-council-actions">
        <p className="syn-council-destination" data-digest-destination="">
          <span className="syn-council-mono">{t("Lands in")}</span>
          <span>{t("{thread} draft", { thread: threadTitle ?? t("This thread") })}</span>
        </p>
        <p className="syn-council-source-meta" data-digest-source="">
          <span className="syn-council-mono">{t("Source")}</span>
          <span>{sourceLabel}</span>
        </p>
        {pendingHandoff !== null && hasPicks ? (
          <CouncilDraftHandoffPreview
            threadId={threadId}
            kind={pendingHandoff}
            threadTitle={threadTitle}
            paneNumber={paneNumber}
            sourceLabel={sourceLabel}
            existingDraftText={existingDraftText}
            payload={pendingHandoff === "remediation" ? remediationDirective : digest}
            onConfirm={onConfirmHandoff}
            onCancel={onCancelHandoff}
          />
        ) : (
          <>
            <button
              type="button"
              className="syn-council-btn syn-council-btn-primary"
              disabled={!hasPicks}
              data-handoff-trigger="remediation"
              onClick={() => onRequestHandoff("remediation")}
            >
              <Waves size={ICON_SIZE} aria-hidden="true" />
              {t("Draft remediation wave")}
            </button>
            <button
              type="button"
              className="syn-council-btn syn-council-btn-rim"
              disabled={!hasPicks}
              data-handoff-trigger="digest"
              onClick={() => onRequestHandoff("digest")}
            >
              <ArrowDownToLine size={ICON_SIZE} aria-hidden="true" />
              {t("Insert into owning draft")}
            </button>
          </>
        )}
      </div>
    </aside>
  );
}

function buildFallbackSourceLabel(
  seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>,
  t: Translator,
): string {
  const countLabel =
    seats.length === 1
      ? t("{count} seat", { count: seats.length })
      : t("{count} seats", { count: seats.length });
  const waveIds = new Set(seats.map((seat) => seat.agent.waveId));
  if (waveIds.size > 1) {
    return `${countLabel} · ${t("{count} waves", { count: waveIds.size })}`;
  }
  return countLabel;
}

export function CouncilVerdictMatrix({
  threadId,
  threadTitle,
  seats,
  scopeKey: explicitScopeKey,
  sourceLabel,
  seatVersionsByKey: explicitVersionsByKey,
  externalChangeNotices,
  onDismissExternalNotices,
  onInspectSeat,
  onInsertDigest,
  onSwitchToRawColumns,
}: CouncilVerdictMatrixProps) {
  const t = useT("council");
  const matrix = useMemo(() => buildCouncilMatrix(seats), [seats]);
  const findingIndex = useMemo(() => indexCouncilFindings(matrix), [matrix]);
  const autoPicks = useMemo(() => selectDefaultSynthesisPicks(matrix), [matrix]);
  const blockerTargets = useMemo(() => selectCouncilBlockerTargets(matrix), [matrix]);

  const storedTopicKey = useCockpitStore(
    (state) => state.councilTopicKeyByThreadId[threadId] ?? null,
  );
  const storedPicks = useCockpitStore((state) => state.councilPicksByThreadId[threadId]);
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);
  const setCouncilPickForThread = useCockpitStore((state) => state.setCouncilPickForThread);
  const existingDraftText = useCockpitStore(
    (state) => state.draftsByThreadId[threadId]?.text ?? "",
  );
  const paneNumber = useCockpitStore((state) => {
    if (state.workspace.order.length <= 1) return null;
    const index = state.workspace.order.indexOf(threadId);
    return index >= 0 ? index + 1 : null;
  });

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

  const effectiveSourceLabel = sourceLabel ?? buildFallbackSourceLabel(seats, t);

  const [showAllSeats, setShowAllSeats] = useState(false);
  const [showAllEvidence, setShowAllEvidence] = useState(false);
  const [pendingHandoff, setPendingHandoff] = useState<{
    readonly kind: "digest" | "remediation";
    readonly threadId: string;
    readonly scopeKey: string | null;
  } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const revealSeat = useRef<string | null>(null);
  const matrixScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceCardRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Subscribe to scoped continuity memory under the exact durable wave or pinned seat set.
  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(effectiveScopeKey),
    () => null,
  );

  const seatsBySubagentId = useMemo(
    () => new Map(matrix.seats.map((seat) => [seat.subagentId, seat])),
    [matrix.seats],
  );

  // Reconcile persisted picks and focused passage against current seat reports:
  // discard stale picks from missing or superseded reports and identify changes explicitly.
  const reconciliation = useMemo(() => {
    const noticesBySeatId = new Map<string, CouncilReportChangeNotice>();
    const addNotice = (
      kind: "changed" | "missing",
      seatId: string,
      seatIndex: number | null,
      seatTitle: string,
      clearedPick: boolean,
    ) => {
      const existing = noticesBySeatId.get(seatId);
      noticesBySeatId.set(seatId, {
        kind: existing?.kind === "missing" ? "missing" : kind,
        seatId,
        seatIndex: existing?.seatIndex ?? seatIndex,
        seatTitle: existing?.seatTitle ?? seatTitle,
        clearedPicksCount: (existing?.clearedPicksCount ?? 0) + (clearedPick ? 1 : 0),
      });
    };

    let survivingPassageSeatKey: string | null = null;
    const savedPassage = scopeMemory?.passage ?? null;
    if (savedPassage !== null) {
      const currentSeat = seatsBySubagentId.get(savedPassage.seatId);
      const currentVersion = currentSeat ? effectiveVersionsByKey.get(currentSeat.key) : undefined;
      if (
        currentSeat === undefined ||
        (savedPassage.hadReport && currentSeat.reportState === "missing")
      ) {
        addNotice(
          "missing",
          savedPassage.seatId,
          savedPassage.seatIndex,
          savedPassage.seatTitle,
          false,
        );
      } else if (
        currentVersion !== undefined &&
        isSeatResultSuperseded(savedPassage, currentVersion)
      ) {
        survivingPassageSeatKey = currentSeat.key;
        addNotice("changed", savedPassage.seatId, currentSeat.seatIndex, currentSeat.title, false);
      } else {
        survivingPassageSeatKey = currentSeat.key;
      }
    }

    const picksTouched = scopeMemory?.picksTouched === true;
    const validPicks: CouncilPickedFinding[] = [];
    const survivingPickMeta: SavedCouncilPickMeta[] = [];
    const stalePickIds: string[] = [];

    if (picksTouched) {
      for (const savedPick of scopeMemory?.picks ?? []) {
        const currentSeat = seatsBySubagentId.get(savedPick.seatId);
        const currentVersion = currentSeat
          ? effectiveVersionsByKey.get(currentSeat.key)
          : undefined;
        if (currentSeat === undefined || currentSeat.reportState === "missing") {
          stalePickIds.push(savedPick.findingId);
          addNotice("missing", savedPick.seatId, null, savedPick.seatId, true);
          continue;
        }
        if (currentVersion !== undefined && isSeatResultSuperseded(savedPick, currentVersion)) {
          stalePickIds.push(savedPick.findingId);
          addNotice("changed", savedPick.seatId, currentSeat.seatIndex, currentSeat.title, true);
          continue;
        }
        const topicSuffix = savedPick.findingId.includes("::")
          ? savedPick.findingId.slice(savedPick.findingId.indexOf("::") + 2)
          : "";
        const resolvedFinding =
          findingIndex.get(savedPick.findingId) ??
          (topicSuffix ? findingIndex.get(`${currentSeat.key}::${topicSuffix}`) : undefined);
        if (resolvedFinding !== undefined) {
          validPicks.push(resolvedFinding);
          survivingPickMeta.push({
            findingId: resolvedFinding.id,
            seatId: currentSeat.subagentId,
            metaFp: currentVersion?.metaFp ?? savedPick.metaFp,
            contentHash: currentVersion?.contentHash ?? savedPick.contentHash,
          });
        } else {
          stalePickIds.push(savedPick.findingId);
        }
      }
    }

    const fallbackPickIds =
      effectiveScopeKey === null ? readPersistedCouncilPicks(storedPicks) : null;
    const fallbackPicks =
      fallbackPickIds === null
        ? autoPicks
        : fallbackPickIds.flatMap((id) => {
            const finding = findingIndex.get(id);
            return finding ? [finding] : [];
          });

    return {
      picksTouched: picksTouched || fallbackPickIds !== null,
      picks: picksTouched ? validPicks : fallbackPicks,
      survivingPickMeta,
      stalePickIds,
      focusedSeatKey: survivingPassageSeatKey,
      notices: [...noticesBySeatId.values()],
    };
  }, [
    autoPicks,
    effectiveScopeKey,
    effectiveVersionsByKey,
    findingIndex,
    scopeMemory,
    seatsBySubagentId,
    storedPicks,
  ]);

  const savedTopicKey =
    scopeMemory?.topicKey ?? (effectiveScopeKey === null ? storedTopicKey : null);
  const selectedRow =
    (savedTopicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === savedTopicKey)) ??
    selectDefaultCouncilRow(matrix.rows);

  const picks = reconciliation.picks;
  const pickedIds = new Set(picks.map((pick) => pick.id));
  const digest = buildPickedSynthesisDigest(picks, matrix);
  const remediationDirective = buildRemediationWaveDirective(picks, threadTitle);
  const inputsByKey = useMemo(() => new Map(seats.map((seat) => [seat.agent.key, seat])), [seats]);
  const pendingSeatKeys = new Set(
    seats
      .filter((seat) => seat.agent.isActive || seat.isLoading || seat.needsOperatorAttention)
      .map((seat) => seat.agent.key),
  );

  // Clear pending handoff automatically if scope or thread changes.
  const activePendingHandoff =
    pendingHandoff !== null &&
    pendingHandoff.threadId === threadId &&
    pendingHandoff.scopeKey === effectiveScopeKey
      ? pendingHandoff.kind
      : null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restore the nested scrollers before the first paint of a revisited wave
  useLayoutEffect(() => {
    const saved = readCouncilScopeMemory(effectiveScopeKey);
    if (bodyRef.current) bodyRef.current.scrollTop = saved?.bodyScrollTop ?? 0;
    if (stripRef.current) stripRef.current.scrollLeft = saved?.stripScrollLeft ?? 0;
    if (matrixScrollElRef.current)
      matrixScrollElRef.current.scrollLeft = saved?.matrixScrollLeft ?? 0;
    if (saved?.matrixScrollTop !== undefined && matrixScrollElRef.current) {
      matrixScrollElRef.current.scrollTop = saved.matrixScrollTop;
    }
    if (saved?.evidenceScrollTop !== undefined && evidenceScrollElRef.current) {
      evidenceScrollElRef.current.scrollTop = saved.evidenceScrollTop;
    }
  }, [effectiveScopeKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- retires stale thread-scoped picks in the Zustand store after a report changes or disappears
  useEffect(() => {
    if (reconciliation.stalePickIds.length === 0) return;
    for (const staleId of reconciliation.stalePickIds) {
      setCouncilPickForThread(threadId, staleId, null);
    }
  }, [reconciliation.stalePickIds, setCouncilPickForThread, threadId]);

  const buildPickMeta = useCallback(
    (finding: CouncilPickedFinding): SavedCouncilPickMeta => {
      const seat = matrix.seats.find((candidate) => candidate.key === finding.seatKey);
      const version = effectiveVersionsByKey.get(finding.seatKey);
      return {
        findingId: finding.id,
        seatId: seat?.subagentId ?? finding.seatSubagentId ?? finding.seatKey,
        metaFp: version?.metaFp ?? "",
        contentHash: version?.contentHash ?? null,
      };
    },
    [effectiveVersionsByKey, matrix.seats],
  );

  const commitScopePicks = useCallback(
    (nextPicksMeta: ReadonlyArray<SavedCouncilPickMeta>) => {
      patchCouncilScopeMemory(effectiveScopeKey, {
        picksTouched: true,
        picks: nextPicksMeta,
      });
    },
    [effectiveScopeKey],
  );

  const touchPicks = (): ReadonlyArray<SavedCouncilPickMeta> => {
    if (reconciliation.picksTouched) return reconciliation.survivingPickMeta;
    const baseMeta = autoPicks.map(buildPickMeta);
    setCouncilPickForThread(threadId, COUNCIL_PICKS_TOUCHED_KEY, "1");
    for (const pick of autoPicks) {
      setCouncilPickForThread(threadId, pick.id, pick.seatKey);
    }
    commitScopePicks(baseMeta);
    return baseMeta;
  };

  const togglePick = (findingId: string) => {
    const base = touchPicks();
    const exists = base.some((item) => item.findingId === findingId);
    if (exists) {
      setCouncilPickForThread(threadId, findingId, null);
      commitScopePicks(base.filter((item) => item.findingId !== findingId));
      return;
    }
    const finding = findingIndex.get(findingId);
    setCouncilPickForThread(threadId, findingId, finding?.seatKey ?? findingId);
    const nextItem: SavedCouncilPickMeta = finding
      ? buildPickMeta(finding)
      : { findingId, seatId: findingId, metaFp: "", contentHash: null };
    commitScopePicks([...base, nextItem]);
  };

  const clearPicks = () => {
    const base = touchPicks();
    for (const item of base) setCouncilPickForThread(threadId, item.findingId, null);
    commitScopePicks([]);
  };

  const recordPassage = useCallback(
    (seat: CouncilMatrixSeat, topicKey?: string | null) => {
      const version = effectiveVersionsByKey.get(seat.key);
      const passage: SavedCouncilPassage = {
        seatId: seat.subagentId,
        seatIndex: seat.seatIndex,
        seatTitle: seat.title,
        metaFp: version?.metaFp ?? "",
        contentHash: version?.contentHash ?? null,
        hadReport: seat.reportState === "ready",
      };
      patchCouncilScopeMemory(effectiveScopeKey, {
        passage,
        ...(topicKey !== undefined ? { topicKey } : {}),
      });
      if (topicKey) {
        setCouncilTopicKeyForThread(threadId, topicKey);
      }
    },
    [effectiveScopeKey, effectiveVersionsByKey, setCouncilTopicKeyForThread, threadId],
  );

  const handleSelectTopic = (topicKey: string) => {
    patchCouncilScopeMemory(effectiveScopeKey, { topicKey });
    setCouncilTopicKeyForThread(threadId, topicKey);
  };

  const jumpToBlockerTarget = useCallback(
    (target: CouncilBlockerTarget) => {
      const seat = matrix.seats.find((candidate) => candidate.key === target.seatKey);
      if (seat === undefined) return;
      revealSeat.current = seat.key;
      recordPassage(seat, target.topicKey);
    },
    [matrix.seats, recordPassage],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- a jump may first mount a capped card or replace its topic, so measure only the committed controls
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
    if (reconciliation.focusedSeatKey === null) return -1;
    return blockerTargets.findIndex((target) => target.seatKey === reconciliation.focusedSeatKey);
  }, [blockerTargets, reconciliation.focusedSeatKey]);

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
    // Refresh saved passage/picks metadata so the dismissed notice does not reappear for this version.
    const nextPatch: {
      passage?: SavedCouncilPassage | null;
      picks?: ReadonlyArray<SavedCouncilPickMeta>;
    } = {};
    if (reconciliation.picksTouched) {
      nextPatch.picks = reconciliation.survivingPickMeta;
    }
    const focused = reconciliation.focusedSeatKey
      ? matrix.seats.find((seat) => seat.key === reconciliation.focusedSeatKey)
      : undefined;
    if (focused) {
      const version = effectiveVersionsByKey.get(focused.key);
      nextPatch.passage = {
        seatId: focused.subagentId,
        seatIndex: focused.seatIndex,
        seatTitle: focused.title,
        metaFp: version?.metaFp ?? "",
        contentHash: version?.contentHash ?? null,
        hadReport: focused.reportState === "ready",
      };
    } else if (scopeMemory?.passage) {
      nextPatch.passage = null;
    }
    patchCouncilScopeMemory(effectiveScopeKey, nextPatch);
    onDismissExternalNotices?.();
  };

  const handleConfirmHandoff = () => {
    if (activePendingHandoff === null || picks.length === 0) return;
    const payload = activePendingHandoff === "remediation" ? remediationDirective : digest;
    setPendingHandoff(null);
    if (payload.trim().length > 0) {
      onInsertDigest(payload);
    }
  };

  // Cap seat strip above 16 seats, ranking exceptions and the focused seat first while keeping visible seats stable.
  const visibleSeatKeys = useMemo(() => {
    if (showAllSeats || matrix.seats.length <= SEAT_STRIP_CAP) {
      return matrix.seats.map((seat) => seat.key);
    }
    const seatBySubagentId = new Map(matrix.seats.map((seat) => [seat.subagentId, seat.key]));
    const prevVisibleKeys = (scopeMemory?.visibleSeatIds ?? [])
      .map((id) => seatBySubagentId.get(id))
      .filter((key): key is string => key !== undefined);
    return selectCappedCouncilSeatKeys(
      matrix.seats,
      SEAT_STRIP_CAP,
      reconciliation.focusedSeatKey,
      prevVisibleKeys,
    );
  }, [matrix.seats, reconciliation.focusedSeatKey, scopeMemory?.visibleSeatIds, showAllSeats]);

  const visibleSeats = useMemo(() => {
    const keySet = new Set(visibleSeatKeys);
    return matrix.seats.filter((seat) => keySet.has(seat.key));
  }, [matrix.seats, visibleSeatKeys]);

  const overviewMarks = useMemo<ReadonlyArray<CouncilOverviewMarkSeat>>(
    () =>
      matrix.seats.map((seat) => ({
        key: seat.key,
        seatIndex: seat.seatIndex,
        title: seat.title,
        kind: visualStateOfSeat(seat),
        selected: seat.key === reconciliation.focusedSeatKey,
      })),
    [matrix.seats, reconciliation.focusedSeatKey],
  );

  const blockerJumpItems = useMemo(
    () =>
      blockerTargets.map((target) => ({
        seatKey: target.seatKey,
        taskId: target.subagentId,
        seatIndex: target.seatIndex,
        seatTitle: target.seatTitle,
        findingLabel: target.findingLabel,
        selected: target.seatKey === reconciliation.focusedSeatKey,
      })),
    [blockerTargets, reconciliation.focusedSeatKey],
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

  return (
    <section
      aria-label={t("Council verdict matrix")}
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
      data-council-scope-key={effectiveScopeKey ?? undefined}
    >
      <SeatScope threadTitle={threadTitle} seats={seats} divergenceCount={matrix.divergenceCount} />
      <CouncilOverviewBar
        marks={overviewMarks}
        blockers={blockerJumpItems}
        failedCount={failedCount}
        approvalCount={approvalCount}
        activeBlockerIndex={activeBlockerIndex}
        onNextBlocker={handleNextBlocker}
        onSelectBlocker={handleSelectBlockerByKey}
      />
      <CouncilChangeNotices notices={combinedNotices} onDismiss={handleDismissNotices} />
      <header className="syn-council-telemetry">
        <div
          className="syn-council-seat-strip"
          ref={stripRef}
          onScroll={(event) =>
            patchCouncilScopeMemory(effectiveScopeKey, {
              stripScrollLeft: event.currentTarget.scrollLeft,
            })
          }
        >
          {visibleSeats.map((seat) => (
            <SeatVerdictCard
              key={seat.key}
              seat={seat}
              input={inputsByKey.get(seat.key)}
              focused={seat.key === reconciliation.focusedSeatKey}
              onInspectSeat={(agent) => {
                recordPassage(seat, selectedRow?.topicKey ?? null);
                onInspectSeat(agent);
              }}
            />
          ))}
          {matrix.seats.length > SEAT_STRIP_CAP ? (
            <button
              type="button"
              className="syn-council-ghost-btn syn-council-expand-btn"
              data-council-expand-seats="true"
              onClick={() => setShowAllSeats((prev) => !prev)}
            >
              {showAllSeats
                ? t("Show exceptions & top {count}", { count: SEAT_STRIP_CAP })
                : t("Show all {count} seats", { count: matrix.seats.length })}
            </button>
          ) : null}
        </div>
        <ConsensusGauge matrix={matrix} pendingSeatKeys={pendingSeatKeys} />
        {onSwitchToRawColumns ? (
          <button type="button" className="syn-council-ghost-btn" onClick={onSwitchToRawColumns}>
            <Columns2 size={ICON_SIZE} aria-hidden="true" />
            {t("Raw Columns")}
          </button>
        ) : null}
      </header>
      <div
        className="syn-council-body"
        ref={bodyRef}
        onScroll={(event) =>
          patchCouncilScopeMemory(effectiveScopeKey, {
            bodyScrollTop: event.currentTarget.scrollTop,
          })
        }
      >
        <div className="syn-council-main">
          <AlignmentMatrix
            matrix={matrix}
            visibleSeats={visibleSeats}
            selectedKey={selectedRow?.topicKey ?? null}
            scrollRef={(el) => {
              matrixScrollElRef.current = el;
            }}
            onScroll={(scrollTop) =>
              patchCouncilScopeMemory(effectiveScopeKey, {
                matrixScrollTop: scrollTop,
                matrixScrollLeft: matrixScrollElRef.current?.scrollLeft,
              })
            }
            onSelect={handleSelectTopic}
          />
          <EvidenceDrawer
            row={selectedRow}
            seats={matrix.seats}
            focusedSeatKey={reconciliation.focusedSeatKey}
            inputsByKey={inputsByKey}
            pickedIds={pickedIds}
            showAllEvidence={showAllEvidence}
            onToggleShowAllEvidence={() => setShowAllEvidence((prev) => !prev)}
            scrollRef={(el) => {
              evidenceScrollElRef.current = el;
            }}
            cardRefs={evidenceCardRefs}
            onScroll={(scrollTop) =>
              patchCouncilScopeMemory(effectiveScopeKey, { evidenceScrollTop: scrollTop })
            }
            onFocusPassage={(seat) => recordPassage(seat, selectedRow?.topicKey ?? null)}
            onTogglePick={togglePick}
            onInspectSeat={onInspectSeat}
          />
        </div>
        <SynthesisBuffer
          threadId={threadId}
          picks={picks}
          seats={matrix.seats}
          threadTitle={threadTitle}
          paneNumber={paneNumber}
          sourceLabel={effectiveSourceLabel}
          existingDraftText={existingDraftText}
          isAutoPicked={!reconciliation.picksTouched}
          digest={digest}
          remediationDirective={remediationDirective}
          pendingHandoff={activePendingHandoff}
          onRequestHandoff={(kind) =>
            setPendingHandoff({ kind, threadId, scopeKey: effectiveScopeKey })
          }
          onConfirmHandoff={handleConfirmHandoff}
          onCancelHandoff={() => setPendingHandoff(null)}
          onRemove={togglePick}
          onClear={clearPicks}
        />
      </div>
    </section>
  );
}

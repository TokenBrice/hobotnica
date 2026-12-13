import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowDownToLine, Check, Columns2, Waves, X } from "lucide-react";
import { useMemo, type CSSProperties, type ReactNode } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { useT, type Translator } from "../../i18n/index.ts";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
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
  selectDefaultCouncilRow,
  selectDefaultSynthesisPicks,
  type CouncilCellSeverity,
  type CouncilMatrixData,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilPickedFinding,
} from "../../state/councilMatrix.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { parseWorkspaceDiffStat } from "../../state/neuralTape.ts";
import { DiffTapeBar } from "./SynapticMeters.tsx";

export interface CouncilVerdictMatrixSeatInput {
  readonly agent: FleetAgentEntry;
  readonly reportMarkdown: string;
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly isLoading?: boolean | undefined;
}

export interface CouncilVerdictMatrixProps {
  readonly threadId: string;
  readonly threadTitle?: string | null | undefined;
  readonly seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onInsertDigest: (markdown: string) => void;
  readonly onSwitchToRawColumns?: (() => void) | undefined;
}

type SeatPillTone = "approve" | "block" | "changes" | "working" | "neutral";
type SeatReportState = "working" | "missing" | "ready";

function seatReportState(input: CouncilVerdictMatrixSeatInput | undefined): SeatReportState {
  if (input === undefined) return "missing";
  if (input.agent.isActive || input.isLoading) return "working";
  return input.reportMarkdown.trim().length === 0 && input.structuredResult === null
    ? "missing"
    : "ready";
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
): { readonly label: string; readonly tone: SeatPillTone } {
  if (input?.agent.isActive || input?.isLoading) return { label: t("WORKING"), tone: "working" };
  if (input?.agent.isFailed) return { label: t("FAILED"), tone: "block" };
  const { verdict } = seat;
  switch (verdict.kind) {
    case "block":
      return {
        label:
          verdict.blockersCount > 0
            ? t("BLOCK ({count})", { count: verdict.blockersCount })
            : t("BLOCK"),
        tone: "block",
      };
    case "changes":
      return { label: t("CHANGES"), tone: "changes" };
    case "warning":
      return { label: t("WARNING"), tone: "changes" };
    case "approve":
      return { label: t("APPROVE"), tone: "approve" };
    case "neutral":
      return { label: input?.agent.isStopped ? t("STOPPED") : t("DONE"), tone: "neutral" };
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
  onInspectSeat,
}: {
  readonly seat: CouncilMatrixSeat;
  readonly input: CouncilVerdictMatrixSeatInput | undefined;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("council");
  const pill = resolveSeatPill(seat, input, t);
  const report = seatReportState(input);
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
      data-report={report}
      title={t("Inspect {title}", { title: seat.title })}
      onClick={() => {
        if (input) onInspectSeat(input.agent);
      }}
    >
      <span className="syn-council-seat-title">{seat.title}</span>
      <span className="syn-council-seat-meta">{meta || seat.providerKey}</span>
      <span className="syn-council-seat-foot">
        <span className="syn-council-verdict" data-tone={pill.tone}>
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
  selectedKey,
  onSelect,
}: {
  readonly matrix: CouncilMatrixData;
  readonly selectedKey: string | null;
  readonly onSelect: (topicKey: string) => void;
}) {
  const t = useT("council");
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, matrix.seats.length)),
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
      <div className="syn-council-matrix-scroll" style={gridStyle}>
        <div className="syn-council-matrix-row syn-council-matrix-head syn-council-mono">
          <span>{t("Topic")}</span>
          {matrix.seats.map((seat) => (
            <span
              key={seat.key}
              className="syn-council-head-seat"
              style={seatColorStyle(seat.providerColorVar)}
            >
              <span className="syn-council-dot" aria-hidden="true" />
              <span>{seat.title}</span>
            </span>
          ))}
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
              {matrix.seats.map((seat) => {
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
  inputsByKey,
  pickedIds,
  onTogglePick,
  onInspectSeat,
}: {
  readonly row: CouncilMatrixTopicRow | null;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly inputsByKey: ReadonlyMap<string, CouncilVerdictMatrixSeatInput>;
  readonly pickedIds: ReadonlySet<string>;
  readonly onTogglePick: (findingId: string) => void;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("council");
  const displayTopic = row ? formatCouncilTopicLabel(row.topicKey, row.topicLabel, t) : null;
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
      </div>
      {row === null ? (
        <p className="syn-council-empty">{t("Select a topic to compare seat evidence.")}</p>
      ) : (
        <div className="syn-council-evidence-grid">
          {seats.map((seat) => {
            const cell = row.cellsBySeatKey[seat.key];
            if (!cell) return null;
            const isPicked = pickedIds.has(cell.findingId);
            const input = inputsByKey.get(seat.key);
            return (
              <article
                key={seat.key}
                className="syn-council-evidence"
                style={seatColorStyle(seat.providerColorVar)}
                aria-label={t("{seat} on {topic}", {
                  seat: seat.title,
                  topic: displayTopic ?? row.topicLabel,
                })}
              >
                <div className="syn-council-evidence-head">
                  <span className="syn-council-dot" aria-hidden="true" />
                  <span>{seat.title}</span>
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
                      aria-label={t("Open {seat} report", { seat: seat.title })}
                      onClick={() => onInspectSeat(input.agent)}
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
                    aria-pressed={isPicked}
                    onClick={() => onTogglePick(cell.findingId)}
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
  picks,
  seats,
  threadTitle,
  isAutoPicked,
  digest,
  onRemove,
  onClear,
  onSpawnWave,
  onInsertDigest,
}: {
  readonly picks: ReadonlyArray<CouncilPickedFinding>;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly threadTitle: string | null | undefined;
  readonly isAutoPicked: boolean;
  readonly digest: string;
  readonly onRemove: (findingId: string) => void;
  readonly onClear: () => void;
  readonly onSpawnWave: () => void;
  readonly onInsertDigest: () => void;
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
        <button
          type="button"
          className="syn-council-btn syn-council-btn-primary"
          disabled={!hasPicks}
          onClick={onSpawnWave}
        >
          <Waves size={ICON_SIZE} aria-hidden="true" />
          {t("Draft remediation wave")}
        </button>
        <button
          type="button"
          className="syn-council-btn syn-council-btn-rim"
          disabled={!hasPicks}
          onClick={onInsertDigest}
        >
          <ArrowDownToLine size={ICON_SIZE} aria-hidden="true" />
          {t("Insert into owning draft")}
        </button>
      </div>
    </aside>
  );
}

export function CouncilVerdictMatrix({
  threadId,
  threadTitle,
  seats,
  onInspectSeat,
  onInsertDigest,
  onSwitchToRawColumns,
}: CouncilVerdictMatrixProps) {
  const t = useT("council");
  const matrix = useMemo(() => buildCouncilMatrix(seats), [seats]);
  const findingIndex = useMemo(() => indexCouncilFindings(matrix), [matrix]);
  const autoPicks = useMemo(() => selectDefaultSynthesisPicks(matrix), [matrix]);
  // Topic and picks live in the store per thread, so inspecting a seat (which closes Compare)
  // or switching lenses never wipes the operator's synthesis.
  const storedTopicKey = useCockpitStore(
    (state) => state.councilTopicKeyByThreadId[threadId] ?? null,
  );
  const storedPicks = useCockpitStore((state) => state.councilPicksByThreadId[threadId]);
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);
  const setCouncilPickForThread = useCockpitStore((state) => state.setCouncilPickForThread);

  const selectedRow =
    (storedTopicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === storedTopicKey)) ??
    selectDefaultCouncilRow(matrix.rows);
  const userPickIds = readPersistedCouncilPicks(storedPicks);
  const picks =
    userPickIds === null
      ? autoPicks
      : userPickIds.flatMap((id) => {
          const finding = findingIndex.get(id);
          return finding ? [finding] : [];
        });
  const pickedIds = new Set(picks.map((pick) => pick.id));
  const digest = buildPickedSynthesisDigest(picks, matrix);
  const inputsByKey = new Map(seats.map((seat) => [seat.agent.key, seat]));
  const pendingSeatKeys = new Set(
    seats.filter((seat) => seat.agent.isActive || seat.isLoading).map((seat) => seat.agent.key),
  );

  // The first edit copies the auto picks into the store so later toggles build on them.
  const touchPicks = (): ReadonlyArray<string> => {
    if (userPickIds !== null) return userPickIds;
    setCouncilPickForThread(threadId, COUNCIL_PICKS_TOUCHED_KEY, "1");
    for (const pick of autoPicks) setCouncilPickForThread(threadId, pick.id, pick.seatKey);
    return autoPicks.map((pick) => pick.id);
  };

  const togglePick = (findingId: string) => {
    const base = touchPicks();
    setCouncilPickForThread(
      threadId,
      findingId,
      base.includes(findingId) ? null : (findingIndex.get(findingId)?.seatKey ?? findingId),
    );
  };

  const clearPicks = () => {
    const base = touchPicks();
    for (const id of base) setCouncilPickForThread(threadId, id, null);
  };

  return (
    <section
      aria-label={t("Council verdict matrix")}
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
    >
      <SeatScope threadTitle={threadTitle} seats={seats} divergenceCount={matrix.divergenceCount} />
      <header className="syn-council-telemetry">
        <div className="syn-council-seat-strip">
          {matrix.seats.map((seat) => (
            <SeatVerdictCard
              key={seat.key}
              seat={seat}
              input={inputsByKey.get(seat.key)}
              onInspectSeat={onInspectSeat}
            />
          ))}
        </div>
        <ConsensusGauge matrix={matrix} pendingSeatKeys={pendingSeatKeys} />
        {onSwitchToRawColumns ? (
          <button type="button" className="syn-council-ghost-btn" onClick={onSwitchToRawColumns}>
            <Columns2 size={ICON_SIZE} aria-hidden="true" />
            {t("Raw Columns")}
          </button>
        ) : null}
      </header>
      <div className="syn-council-body">
        <div className="syn-council-main">
          <AlignmentMatrix
            matrix={matrix}
            selectedKey={selectedRow?.topicKey ?? null}
            onSelect={(topicKey) => setCouncilTopicKeyForThread(threadId, topicKey)}
          />
          <EvidenceDrawer
            row={selectedRow}
            seats={matrix.seats}
            inputsByKey={inputsByKey}
            pickedIds={pickedIds}
            onTogglePick={togglePick}
            onInspectSeat={onInspectSeat}
          />
        </div>
        <SynthesisBuffer
          picks={picks}
          seats={matrix.seats}
          threadTitle={threadTitle}
          isAutoPicked={userPickIds === null}
          digest={digest}
          onRemove={togglePick}
          onClear={clearPicks}
          onSpawnWave={() => onInsertDigest(buildRemediationWaveDirective(picks, threadTitle))}
          onInsertDigest={() => onInsertDigest(digest)}
        />
      </div>
    </section>
  );
}

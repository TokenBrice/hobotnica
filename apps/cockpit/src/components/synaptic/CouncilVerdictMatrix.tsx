import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowDownToLine, Check, Columns2, Waves, X } from "lucide-react";
import { useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import {
  buildCouncilMatrix,
  buildPickedSynthesisDigest,
  buildRemediationWaveDirective,
  COUNCIL_SEVERITY_LABELS,
  indexCouncilFindings,
  isPickableCell,
  selectDefaultCouncilRow,
  selectDefaultSynthesisPicks,
  type CouncilCellSeverity,
  type CouncilMatrixData,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilPickedFinding,
} from "../../state/councilMatrix.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";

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

const ICON_SIZE = 14;

function seatColorStyle(colorVar: string): CSSProperties {
  return { "--syn-seat-color": colorVar } as CSSProperties;
}

function resolveSeatPill(
  seat: CouncilMatrixSeat,
  input: CouncilVerdictMatrixSeatInput | undefined,
): { readonly label: string; readonly tone: SeatPillTone } {
  if (input?.agent.isActive || input?.isLoading) return { label: "WORKING", tone: "working" };
  if (input?.agent.isFailed) return { label: "FAILED", tone: "block" };
  const { verdict } = seat;
  switch (verdict.kind) {
    case "block":
      return {
        label: verdict.blockersCount > 0 ? `BLOCK (${verdict.blockersCount})` : "BLOCK",
        tone: "block",
      };
    case "changes":
      return { label: "CHANGES", tone: "changes" };
    case "warning":
      return { label: "WARNING", tone: "changes" };
    case "approve":
      return { label: "APPROVE", tone: "approve" };
    case "neutral":
      return { label: input?.agent.isStopped ? "STOPPED" : "DONE", tone: "neutral" };
  }
}

function SeverityPill({
  severity,
  title,
}: {
  readonly severity: CouncilCellSeverity;
  readonly title?: string | undefined;
}) {
  return (
    <span className="syn-sev" data-sev={severity} title={title}>
      {COUNCIL_SEVERITY_LABELS[severity]}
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
  const pill = resolveSeatPill(seat, input);
  const meta = [
    seat.modelLabel,
    seat.tokenCount === null ? null : `${formatCompactTokens(seat.tokenCount)} tok`,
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
      title={`Inspect ${seat.title}`}
      onClick={() => {
        if (input) onInspectSeat(input.agent);
      }}
    >
      <span className="syn-council-seat-title">{seat.title}</span>
      <span className="syn-council-seat-meta">{meta || seat.providerKey}</span>
      <span className="syn-council-verdict" data-tone={pill.tone}>
        {pill.label}
      </span>
    </button>
  );
}

const GAUGE_ARC = "M 12 62 A 48 48 0 0 1 108 62";

function ConsensusGauge({ matrix }: { readonly matrix: CouncilMatrixData }) {
  const percent = matrix.alignedPercent;
  const blockerDivergence = matrix.rows.filter(
    (row) => row.hasDivergence && row.highestSeverity === "blocker",
  ).length;
  const caption =
    blockerDivergence > 0
      ? `${blockerDivergence} BLOCKER DIVERGENCE`
      : matrix.divergenceCount > 0
        ? `${matrix.divergenceCount} DIVERGENT ${matrix.divergenceCount === 1 ? "TOPIC" : "TOPICS"}`
        : "FULL CONSENSUS";
  return (
    <div
      className="syn-council-gauge syn-surface"
      data-split={matrix.splitVerdict ? "true" : "false"}
    >
      <svg viewBox="0 0 120 70" role="img" aria-label={`Consensus ${percent}% aligned`}>
        <path className="syn-council-gauge-track" d={GAUGE_ARC} pathLength={100} />
        <path
          className="syn-council-gauge-value"
          d={GAUGE_ARC}
          pathLength={100}
          strokeDasharray={`${percent} 100`}
        />
        <text className="syn-council-gauge-pct" x="60" y="58" textAnchor="middle">
          {`${percent}%`}
        </text>
      </svg>
      <div className="syn-council-gauge-copy">
        <span className="syn-council-mono">{`${percent}% ALIGNED · ${caption}`}</span>
        {matrix.splitVerdict ? (
          <span className="syn-council-mono syn-council-split-badge">SPLIT VERDICT</span>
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
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, matrix.seats.length)),
  } as CSSProperties;
  return (
    <section
      aria-label="Alignment matrix"
      className="syn-council-panel syn-council-matrix syn-surface"
    >
      <div className="syn-council-panel-head syn-council-mono">
        <span>Alignment matrix</span>
        <span>{`· ${matrix.rows.length} ${matrix.rows.length === 1 ? "topic" : "topics"}`}</span>
      </div>
      <div className="syn-council-matrix-scroll" style={gridStyle}>
        <div className="syn-council-matrix-row syn-council-matrix-head syn-council-mono">
          <span>Topic</span>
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
          <p className="syn-council-empty">No findings to align yet.</p>
        ) : (
          matrix.rows.map((row) => (
            <button
              key={row.topicKey}
              type="button"
              className="syn-council-matrix-row"
              aria-pressed={row.topicKey === selectedKey}
              data-topic-key={row.topicKey}
              data-divergent={row.hasDivergence ? "true" : "false"}
              onClick={() => onSelect(row.topicKey)}
            >
              <span className="syn-council-topic">
                {row.hasDivergence ? (
                  <span className="syn-council-divergence" title="Seats diverge on this topic" />
                ) : null}
                <span>{row.topicLabel}</span>
              </span>
              {matrix.seats.map((seat) => {
                const cell = row.cellsBySeatKey[seat.key];
                return (
                  <SeverityPill
                    key={seat.key}
                    severity={cell?.severity ?? "na"}
                    title={cell ? `${seat.title}: ${cell.label}` : undefined}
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
  pickedIds,
  onTogglePick,
}: {
  readonly row: CouncilMatrixTopicRow | null;
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly pickedIds: ReadonlySet<string>;
  readonly onTogglePick: (findingId: string) => void;
}) {
  return (
    <section
      aria-label="Evidence and divergence"
      className="syn-council-panel syn-council-drawer syn-surface-rim"
    >
      <div className="syn-council-panel-head syn-council-mono">
        <span>Evidence</span>
        {row ? (
          <>
            <span className="syn-council-drawer-title">{row.topicLabel}</span>
            <SeverityPill severity={row.highestSeverity} />
            {row.hasDivergence ? (
              <span className="syn-council-split-badge">DIVERGENT</span>
            ) : (
              <span>ALIGNED</span>
            )}
          </>
        ) : null}
      </div>
      {row === null ? (
        <p className="syn-council-empty">Select a topic to compare seat evidence.</p>
      ) : (
        <div className="syn-council-evidence-grid">
          {seats.map((seat) => {
            const cell = row.cellsBySeatKey[seat.key];
            if (!cell) return null;
            const isPicked = pickedIds.has(cell.findingId);
            return (
              <article
                key={seat.key}
                className="syn-council-evidence"
                style={seatColorStyle(seat.providerColorVar)}
                aria-label={`${seat.title} on ${row.topicLabel}`}
              >
                <div className="syn-council-evidence-head">
                  <span className="syn-council-dot" aria-hidden="true" />
                  <span>{seat.title}</span>
                  <SeverityPill severity={cell.severity} />
                </div>
                <p className="syn-council-evidence-label">{cell.label}</p>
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
                        Added
                      </>
                    ) : (
                      "+ Add to Synthesis"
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

function FiberConnectorAccent() {
  const gradientId = `syn-fiber-${useId().replace(/[^a-zA-Z0-9_-]/gu, "")}`;
  const stroke = `url(#${gradientId})`;
  return (
    <svg className="syn-council-fiber" viewBox="0 0 30 34" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" className="syn-council-fiber-stop-b" />
          <stop offset="100%" className="syn-council-fiber-stop-a" />
        </linearGradient>
      </defs>
      <path d="M1 4 C 12 4, 14 17, 27 17" stroke={stroke} />
      <path d="M1 17 L 27 17" stroke={stroke} />
      <path d="M1 30 C 12 30, 14 17, 27 17" stroke={stroke} />
      <circle cx="27" cy="17" r="2.4" />
    </svg>
  );
}

function SynthesisBuffer({
  picks,
  isAutoPicked,
  digest,
  onRemove,
  onClear,
  onSpawnWave,
  onInsertDigest,
}: {
  readonly picks: ReadonlyArray<CouncilPickedFinding>;
  readonly isAutoPicked: boolean;
  readonly digest: string;
  readonly onRemove: (findingId: string) => void;
  readonly onClear: () => void;
  readonly onSpawnWave: () => void;
  readonly onInsertDigest: () => void;
}) {
  const hasPicks = picks.length > 0;
  return (
    <aside
      aria-label="Synthesis buffer"
      className="syn-council-panel syn-council-buffer syn-surface-brand"
    >
      <div className="syn-council-panel-head syn-council-buffer-head syn-council-mono">
        <FiberConnectorAccent />
        <span>{`SYNTHESIS BUFFER · ${picks.length} PICKED ${picks.length === 1 ? "FINDING" : "FINDINGS"}`}</span>
      </div>
      <div className="syn-council-auto">
        <span>
          {isAutoPicked && hasPicks
            ? "Auto-picked top blockers and majors"
            : "Your picked findings"}
        </span>
        <button
          type="button"
          className="syn-council-link-btn"
          disabled={!hasPicks}
          onClick={onClear}
        >
          Clear
        </button>
      </div>
      <ul className="syn-council-buffer-list" aria-label="Picked findings">
        {hasPicks ? (
          picks.map((pick) => (
            <li
              key={pick.id}
              className="syn-council-pick"
              style={seatColorStyle(pick.providerColorVar)}
            >
              <span className="syn-council-pick-rail" aria-hidden="true" />
              <div className="syn-council-pick-body">
                <div className="syn-council-pick-meta">
                  <SeverityPill severity={pick.severity} />
                  <span>{`${pick.topicLabel} · ${pick.seatTitle}`}</span>
                </div>
                <p className="syn-council-pick-summary">{pick.summary}</p>
              </div>
              <button
                type="button"
                className="syn-council-icon-btn"
                aria-label={`Remove ${pick.topicLabel} from ${pick.seatTitle}`}
                onClick={() => onRemove(pick.id)}
              >
                <X size={ICON_SIZE} aria-hidden="true" />
              </button>
            </li>
          ))
        ) : (
          <li className="syn-council-empty">Add findings from the evidence drawer.</li>
        )}
      </ul>
      <div className="syn-council-preview-label syn-council-mono">Generated digest preview</div>
      <pre className="syn-council-preview" aria-label="Generated digest preview">
        {digest}
      </pre>
      <div className="syn-council-actions">
        <button
          type="button"
          className="syn-council-btn syn-council-btn-primary"
          disabled={!hasPicks}
          onClick={onSpawnWave}
        >
          <Waves size={ICON_SIZE} aria-hidden="true" />
          Spawn Remediation Wave
        </button>
        <button
          type="button"
          className="syn-council-btn syn-council-btn-rim"
          disabled={!hasPicks}
          onClick={onInsertDigest}
        >
          <ArrowDownToLine size={ICON_SIZE} aria-hidden="true" />
          Insert into Parent Composer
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
  const matrix = useMemo(() => buildCouncilMatrix(seats), [seats]);
  const findingIndex = useMemo(() => indexCouncilFindings(matrix), [matrix]);
  const autoPicks = useMemo(() => selectDefaultSynthesisPicks(matrix), [matrix]);
  // Both selections are scoped to the thread they were made in, so switching threads resets them.
  const [selection, setSelection] = useState<{
    readonly threadId: string;
    readonly topicKey: string;
  } | null>(null);
  const [pickState, setPickState] = useState<{
    readonly threadId: string;
    readonly ids: ReadonlyArray<string>;
  } | null>(null);

  const selectedRow =
    (selection?.threadId === threadId
      ? matrix.rows.find((row) => row.topicKey === selection.topicKey)
      : undefined) ?? selectDefaultCouncilRow(matrix.rows);
  const userPickIds = pickState?.threadId === threadId ? pickState.ids : null;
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

  const togglePick = (findingId: string) => {
    const base = userPickIds ?? autoPicks.map((pick) => pick.id);
    setPickState({
      threadId,
      ids: base.includes(findingId) ? base.filter((id) => id !== findingId) : [...base, findingId],
    });
  };

  return (
    <section
      aria-label="Council verdict matrix"
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
    >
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
        <ConsensusGauge matrix={matrix} />
        {onSwitchToRawColumns ? (
          <button type="button" className="syn-council-ghost-btn" onClick={onSwitchToRawColumns}>
            <Columns2 size={ICON_SIZE} aria-hidden="true" />
            Raw Columns
          </button>
        ) : null}
      </header>
      <div className="syn-council-body">
        <div className="syn-council-main">
          <AlignmentMatrix
            matrix={matrix}
            selectedKey={selectedRow?.topicKey ?? null}
            onSelect={(topicKey) => setSelection({ threadId, topicKey })}
          />
          <EvidenceDrawer
            row={selectedRow}
            seats={matrix.seats}
            pickedIds={pickedIds}
            onTogglePick={togglePick}
          />
        </div>
        <SynthesisBuffer
          picks={picks}
          isAutoPicked={userPickIds === null}
          digest={digest}
          onRemove={togglePick}
          onClear={() => setPickState({ threadId, ids: [] })}
          onSpawnWave={() => onInsertDigest(buildRemediationWaveDirective(picks, threadTitle))}
          onInsertDigest={() => onInsertDigest(digest)}
        />
      </div>
    </section>
  );
}

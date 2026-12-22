import type { CSSProperties } from "react";
import type {
  WireDelegatedVerdict,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowRight, ChevronDown, ChevronRight, Columns2, Crosshair, Save } from "lucide-react";
import { useMemo, useState } from "react";

import { getT, useT, type Translator } from "../../i18n/index.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../../state/fleetReducer.ts";
import { formatWaveLabel } from "../../state/fleetWaveLabel.ts";
import { describeAgentStatus, type AgentStatusDescription } from "../../state/subagentFormat.ts";
import { SeatExceptionGlyph } from "./SeatExceptionGlyph.tsx";
import { useBlockerCursor } from "./SynapticWaveGraph.tsx";
import {
  exceptionDataValue,
  formatBlockerJumpAriaLabel,
  isBlockingVerdict,
  resolveNextBlocker,
  resolveSeatException,
  resolveSeatIdentity,
  windowWaveSeats,
  type SeatExceptionKind,
  type SeatIdentity,
} from "./waveSeatHelpers.ts";

type ReportTone = "success" | "working" | "needs" | "failed" | "muted";
type OverviewMarkShape = "chevron" | "cross" | "diamond" | "hollow" | "tick";

export interface WaveReportSeat {
  readonly agent: FleetAgentEntry;
  readonly identity: SeatIdentity;
  readonly status: AgentStatusDescription;
  readonly tone: ReportTone;
  readonly exception: SeatExceptionKind | null;
  /** True for operator approvals, failed runs, or completed reviews with blocking verdicts. */
  readonly blocking: boolean;
  readonly verdict: WireDelegatedVerdict | null;
  /** Projected prose only: the report never fetches raw turn items. */
  readonly outcome: string | null;
  readonly activity: string | null;
  readonly changedPaths: ReadonlyArray<string>;
}

export interface WaveReport {
  readonly summary: string;
  readonly live: boolean;
  readonly seats: ReadonlyArray<WaveReportSeat>;
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly needsYou: number;
  readonly failed: number;
  readonly stopped: number;
  readonly blockingVerdicts: number;
  readonly missingReports: number;
  readonly fileScope: ReadonlyArray<string>;
}

const CHANGE_OPS = new Set(["edit", "write"]);
/** Per-seat chevron/tick/hollow overview holds up to 48 seats before aggregating into bars. */
const PER_SEAT_MARK_LIMIT = 48;
const REPORT_SEAT_WINDOW = 16;
const FOCUS_REPORT_SEAT_WINDOW = 8;
const SEAT_PATH_LIMIT = 3;
const SCOPE_PATH_LIMIT = 8;

function verdictLabel(verdict: WireDelegatedVerdict["verdict"], t: Translator): string {
  switch (verdict) {
    case "approve":
      return t("Approve");
    case "block":
      return t("Blocking verdict");
    case "changes":
      return t("Changes");
    case "warning":
      return t("Warning");
    case "neutral":
      return t("Neutral");
  }
}

function toneOf(status: AgentStatusDescription): ReportTone {
  if (status.needsOperatorAttention) return "needs";
  if (status.kind === "failed") return "failed";
  if (status.kind === "done") return "success";
  if (status.kind === "stopped" || status.kind === "interrupted") return "muted";
  return status.isActive ? "working" : "muted";
}

function firstLine(text: string | null | undefined): string | null {
  const line = text
    ?.split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line === undefined ? null : line;
}

function changedPathsOf(agent: FleetAgentEntry): ReadonlyArray<string> {
  const latest = new Map<string, number>();
  for (const entry of agent.workingSet) {
    if (!CHANGE_OPS.has(entry.op)) continue;
    latest.set(entry.path, Math.max(entry.at, latest.get(entry.path) ?? -Infinity));
  }
  return [...latest].toSorted((a, b) => b[1] - a[1]).map(([path]) => path);
}

function markShapeOf(seat: WaveReportSeat): OverviewMarkShape {
  if (seat.exception === "blocking_verdict") return "chevron";
  if (seat.exception === "failed") return "cross";
  if (seat.exception === "needs_you") return "diamond";
  if (seat.status.isActive) return "hollow";
  if (seat.tone === "success" && (seat.verdict !== null || seat.outcome !== null)) return "tick";
  return "hollow";
}

function isFoldableHealthySeat(seat: WaveReportSeat): boolean {
  if (seat.blocking) return false;
  if (seat.status.isActive) return true;
  return seat.outcome === null && seat.changedPaths.length === 0;
}

/** Pure projection of one wave into the Stage report; preserves stable seat order without re-sorting. */
export function buildWaveReport(
  wave: FleetWaveGroup,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
  t: Translator = getT("fleet"),
): WaveReport {
  const seats = wave.agents.map((agent): WaveReportSeat => {
    const childShell =
      agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;
    const status = describeAgentStatus(agent, childShell);
    const tone = toneOf(status);
    const verdict = agent.structuredVerdict ?? null;
    const exception = resolveSeatException(agent, status);
    const outcome =
      tone === "failed"
        ? (firstLine(agent.failureSummary) ?? firstLine(agent.resultPreview))
        : (firstLine(verdict?.summary) ??
          firstLine(agent.resultPreview) ??
          firstLine(agent.fullResult));
    const activity = status.isActive
      ? (agent.currentActivityLabel ??
        (agent.activeToolName !== null
          ? t("Running {tool}", { tool: agent.activeToolName })
          : status.label))
      : null;
    return {
      agent,
      identity: resolveSeatIdentity(agent),
      status,
      tone,
      exception,
      blocking: exception !== null,
      verdict,
      outcome,
      activity,
      changedPaths: changedPathsOf(agent),
    };
  });
  const count = (tone: ReportTone) => seats.filter((seat) => seat.tone === tone).length;
  const fileScope = [...new Set(seats.flatMap((seat) => seat.changedPaths))].toSorted();
  const report = {
    live: seats.some((seat) => seat.status.isActive || seat.agent.isPaused),
    seats,
    total: seats.length,
    done: count("success"),
    running: count("working"),
    needsYou: count("needs"),
    failed: count("failed"),
    stopped: count("muted"),
    blockingVerdicts: seats.filter((seat) => isBlockingVerdict(seat.verdict)).length,
    missingReports: seats.filter(
      (seat) =>
        seat.status.isTerminal &&
        seat.tone !== "failed" &&
        seat.verdict === null &&
        seat.outcome === null,
    ).length,
    fileScope,
  };
  return { ...report, summary: describeWaveReport(report, t) };
}

function describeWaveReport(report: Omit<WaveReport, "summary">, t: Translator): string {
  const parts: string[] = [];
  if (report.live) {
    if (report.needsYou > 0) parts.push(t("{count} need you", { count: report.needsYou }));
    if (report.failed > 0) parts.push(t("{count} failed", { count: report.failed }));
    parts.push(t("{count} running", { count: report.running }));
    if (report.done > 0) parts.push(t("{count} done", { count: report.done }));
  } else {
    parts.push(
      report.done === report.total
        ? report.total === 1
          ? t("All {count} seat returned", { count: report.total })
          : t("All {count} seats returned", { count: report.total })
        : t("{done} of {count} returned", { done: report.done, count: report.total }),
    );
    if (report.failed > 0) parts.push(t("{count} failed", { count: report.failed }));
    if (report.stopped > 0) parts.push(t("{count} stopped", { count: report.stopped }));
  }
  if (report.blockingVerdicts > 0) {
    parts.push(
      report.blockingVerdicts === 1
        ? t("{count} blocking verdict", { count: report.blockingVerdicts })
        : t("{count} blocking verdicts", { count: report.blockingVerdicts }),
    );
  }
  if (report.missingReports > 0) {
    parts.push(t("{count} without a report", { count: report.missingReports }));
  }
  return `${parts.join(" · ")}.`;
}

function OverviewMarkSvg({ shape }: { readonly shape: OverviewMarkShape }) {
  if (shape === "chevron") {
    return (
      <svg viewBox="0 0 10 14" width={10} height={14} className="syn-report-mark-svg">
        <path
          d="M1 5L5 1.5L9 5V12.5L5 9.2L1 12.5Z"
          fill="currentColor"
          fillOpacity={0.32}
          stroke="currentColor"
          strokeWidth={1.2}
        />
      </svg>
    );
  }
  if (shape === "cross") {
    return (
      <svg viewBox="0 0 10 14" width={10} height={14} className="syn-report-mark-svg">
        <path
          d="M2 4L8 10M8 4L2 10"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="square"
        />
      </svg>
    );
  }
  if (shape === "diamond") {
    return (
      <svg viewBox="0 0 10 14" width={10} height={14} className="syn-report-mark-svg">
        <polygon points="5,2 9,7 5,12 1,7" fill="none" stroke="currentColor" strokeWidth={1.35} />
      </svg>
    );
  }
  if (shape === "tick") {
    return (
      <svg viewBox="0 0 10 14" width={10} height={14} className="syn-report-mark-svg">
        <path d="M1 5L3.5 2.5H9V10.5L6.5 13H1Z" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 10 14" width={10} height={14} className="syn-report-mark-svg">
      <path
        d="M1.5 5.2L3.7 3H8.5V10.3L6.3 12.5H1.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
      />
    </svg>
  );
}

function ReportBars({ report }: { readonly report: WaveReport }) {
  if (report.total <= PER_SEAT_MARK_LIMIT) {
    const showSparseLabels = report.total > 8;
    const lastIndex = report.seats.length - 1;
    return (
      <div
        aria-hidden="true"
        className="syn-report-bars"
        data-overview-marks=""
        style={
          {
            "--report-size": Math.max(1, report.total),
            "--report-compact-size": Math.max(
              1,
              report.total > 24 ? Math.ceil(report.total / 2) : report.total,
            ),
          } as CSSProperties
        }
      >
        {report.seats.map((seat, position) => {
          const shape = markShapeOf(seat);
          const showLabel =
            seat.identity.numberLabel !== null &&
            (seat.blocking || !showSparseLabels || position === 0 || position === lastIndex);
          return (
            <i
              key={seat.identity.id}
              data-report-mark={seat.identity.id}
              data-seat-index={
                seat.identity.seatIndex !== null ? String(seat.identity.seatIndex) : undefined
              }
              data-mark-shape={shape}
              data-tone={seat.tone}
              data-exception={exceptionDataValue(seat.exception)}
              className="syn-report-mark"
            >
              <OverviewMarkSvg shape={shape} />
              {showLabel ? (
                <span className="syn-report-mark-num">{seat.identity.numberLabel}</span>
              ) : null}
            </i>
          );
        })}
      </div>
    );
  }
  const cleanDone = Math.max(0, report.done - report.blockingVerdicts);
  const segments: ReadonlyArray<readonly [string, number]> = [
    ["needs", report.needsYou],
    ["failed", report.failed],
    ["blocking", report.blockingVerdicts],
    ["working", report.running],
    ["success", cleanDone],
    ["muted", report.stopped],
  ];
  return (
    <div aria-hidden="true" className="syn-report-bars" data-aggregated="true">
      {segments
        .filter(([, count]) => count > 0)
        .map(([tone, count]) => (
          <i key={tone} data-tone={tone} style={{ flexGrow: count }} />
        ))}
    </div>
  );
}

function SeatOutcome({ seat }: { readonly seat: WaveReportSeat }) {
  const t = useT("fleet");
  if (seat.status.isActive) {
    return (
      <>
        <span data-report-activity="" className="syn-report-activity">
          {seat.activity}
        </span>
        {seat.agent.latestSnippet !== null ? (
          <span data-report-latest="" className="syn-report-detail">
            {firstLine(seat.agent.latestSnippet)}
          </span>
        ) : null}
      </>
    );
  }
  return seat.outcome !== null ? (
    <span data-report-outcome="" className="syn-report-detail">
      {seat.outcome}
    </span>
  ) : (
    <span data-report-outcome="missing" className="syn-report-detail" data-quiet="true">
      {seat.status.isTerminal ? t("No report yet") : (seat.status.detail ?? seat.status.label)}
    </span>
  );
}

export interface StageWaveReportProps {
  readonly wave: FleetWaveGroup;
  readonly report: WaveReport;
  readonly focusMode?: boolean | undefined;
  readonly threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>> | undefined;
  readonly pinnedCompare: {
    readonly keys: ReadonlyArray<string>;
    readonly stale: number;
  } | null;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onComparePinned: (keys: ReadonlyArray<string>) => void;
  readonly onLocateWave: (() => void) | null;
  readonly onSaveRoster: () => void;
}

export function StageWaveReport({
  wave,
  report,
  focusMode = false,
  threadsById,
  pinnedCompare,
  onInspect,
  onComparePinned,
  onLocateWave,
  onSaveRoster,
}: StageWaveReportProps) {
  const t = useT("fleet");
  const [showAllSeats, setShowAllSeats] = useState(false);
  const [showFoldedHealthy, setShowFoldedHealthy] = useState(false);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedSeatId, setFocusedSeatId] = useState<string | null>(null);
  const blockerCursorId = useBlockerCursor((state) => state.seatId);

  const visibleScope = report.fileScope.slice(0, SCOPE_PATH_LIMIT);
  const waveLabel = formatWaveLabel(wave);

  const blockerAgents = useMemo(
    () => report.seats.filter((seat) => seat.blocking).map((seat) => seat.agent),
    [report.seats],
  );
  const nextBlocker = useMemo(
    () => resolveNextBlocker(blockerAgents, blockerCursorId),
    [blockerAgents, blockerCursorId],
  );

  const seatById = useMemo(
    () => new Map(report.seats.map((seat) => [seat.identity.id, seat])),
    [report.seats],
  );

  const foldedHealthyCount = useMemo(
    () =>
      focusMode
        ? report.seats.filter(
            (seat) =>
              isFoldableHealthySeat(seat) &&
              !revealedIds.has(seat.identity.id) &&
              seat.identity.id !== focusedSeatId,
          ).length
        : 0,
    [focusMode, focusedSeatId, report.seats, revealedIds],
  );

  const candidateSeats = useMemo(() => {
    if (!focusMode || showFoldedHealthy) return report.seats;
    return report.seats.filter(
      (seat) =>
        !isFoldableHealthySeat(seat) ||
        revealedIds.has(seat.identity.id) ||
        seat.identity.id === focusedSeatId,
    );
  }, [focusMode, focusedSeatId, report.seats, revealedIds, showFoldedHealthy]);

  const rowWindow = focusMode ? FOCUS_REPORT_SEAT_WINDOW : REPORT_SEAT_WINDOW;
  const visibleSeats = useMemo(() => {
    if (showAllSeats || candidateSeats.length <= rowWindow) return candidateSeats;
    const pinned = new Set(revealedIds);
    if (focusedSeatId !== null) pinned.add(focusedSeatId);
    const keptAgents = windowWaveSeats({
      agents: candidateSeats.map((seat) => seat.agent),
      limit: rowWindow,
      threadsById,
      pinnedSeatIds: pinned,
    });
    const keptSet = new Set(keptAgents);
    return candidateSeats.filter((seat) => keptSet.has(seat.agent));
  }, [candidateSeats, focusedSeatId, revealedIds, rowWindow, showAllSeats, threadsById]);

  const hiddenSeatCount = candidateSeats.length - visibleSeats.length;

  const handleJumpBlocker = () => {
    if (nextBlocker === null) return;
    const targetIdentity = resolveSeatIdentity(nextBlocker.target);
    useBlockerCursor.setState({ seatId: targetIdentity.id });
    setRevealedIds((prev) => {
      if (prev.has(targetIdentity.id)) return prev;
      const next = new Set(prev);
      next.add(targetIdentity.id);
      return next;
    });
    onInspect(nextBlocker.target);
  };

  return (
    <section
      aria-label={t("{wave} report", { wave: waveLabel })}
      data-stage-wave-report={wave.waveId}
      data-report-state={report.live ? "live" : "finished"}
      data-focus-mode={focusMode ? "true" : undefined}
      className="syn-report"
    >
      <header className="syn-report-head">
        <div className="syn-report-row">
          <span className="syn-report-k">{report.live ? t("Live wave") : t("Wave report")}</span>
          <span data-report-tally="" className="syn-report-minor">
            {report.live
              ? t("{done} of {count} running", { done: report.running, count: report.total })
              : t("{done} of {count} done", { done: report.done, count: report.total })}
          </span>
          {nextBlocker !== null ? (
            <button
              type="button"
              data-report-next-blocker=""
              aria-label={formatBlockerJumpAriaLabel(nextBlocker, t)}
              onClick={handleJumpBlocker}
              className="wave-blocker-jump"
            >
              <SeatExceptionGlyph
                kind={
                  seatById.get(resolveSeatIdentity(nextBlocker.target).id)?.exception ??
                  "blocking_verdict"
                }
                size={10}
              />
              <span>{nextBlocker.isFirst ? t("First blocker") : t("Next blocker")}</span>
              <span className="wave-blocker-jump-count">
                {nextBlocker.isFirst
                  ? String(nextBlocker.total)
                  : `${nextBlocker.index + 1}/${nextBlocker.total}`}
              </span>
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <ReportBars report={report} />
        <p data-report-summary="" className="syn-report-summary">
          {report.summary}
        </p>
      </header>

      {visibleSeats.length > 0 ? (
        <ol aria-label={t("{wave} outcomes", { wave: waveLabel })} className="syn-report-seats">
          {visibleSeats.map((seat) => {
            const paths = seat.changedPaths.slice(0, SEAT_PATH_LIMIT);
            const extra = seat.changedPaths.length - paths.length;
            const statusSummary =
              seat.exception === "blocking_verdict" ? t("Blocking verdict") : seat.status.label;
            return (
              <li key={seat.identity.id}>
                <button
                  type="button"
                  data-report-seat={seat.agent.key}
                  data-seat-identity={seat.identity.id}
                  data-seat-index={
                    seat.identity.seatIndex !== null ? String(seat.identity.seatIndex) : undefined
                  }
                  data-tone={seat.tone}
                  data-blocking={seat.blocking ? "true" : undefined}
                  data-exception={exceptionDataValue(seat.exception)}
                  aria-label={
                    seat.identity.seatIndex !== null
                      ? t("Inspect Seat {index}, {title}, {status}", {
                          index: seat.identity.seatIndex,
                          title: seat.agent.title,
                          status: statusSummary,
                        })
                      : t("Inspect {title}, {status}", {
                          title: seat.agent.title,
                          status: statusSummary,
                        })
                  }
                  onFocus={() => setFocusedSeatId(seat.identity.id)}
                  onClick={() => onInspect(seat.agent)}
                  className="syn-report-seat"
                >
                  {seat.identity.numberLabel !== null ? (
                    <small data-seat-badge="" className="syn-report-index">
                      {seat.identity.numberLabel}
                    </small>
                  ) : (
                    <small
                      data-seat-badge="unnumbered"
                      aria-hidden="true"
                      className="syn-report-index syn-report-index-unnumbered"
                    >
                      ·
                    </small>
                  )}
                  <span className="syn-report-main">
                    <span className="syn-report-line">
                      {seat.exception !== null ? (
                        <SeatExceptionGlyph kind={seat.exception} size={10} />
                      ) : null}
                      <span className="syn-report-title">{seat.agent.title}</span>
                      <span data-report-status="" className="syn-report-status">
                        {seat.status.label}
                      </span>
                      {seat.verdict !== null ? (
                        <span
                          data-report-verdict={seat.verdict.verdict}
                          className="syn-report-verdict"
                        >
                          {verdictLabel(seat.verdict.verdict, t)}
                          {(seat.verdict.blockersCount ?? 0) > 0
                            ? ` · ${
                                seat.verdict.blockersCount === 1
                                  ? t("{count} blocker", { count: 1 })
                                  : t("{count} blockers", { count: seat.verdict.blockersCount! })
                              }`
                            : ""}
                        </span>
                      ) : null}
                    </span>
                    <SeatOutcome seat={seat} />
                    {paths.length > 0 ? (
                      <span data-report-paths="" className="syn-report-paths">
                        {paths.map((path) => (
                          <span key={path} title={path}>
                            {path}
                          </span>
                        ))}
                        {extra > 0 ? <span>+{extra}</span> : null}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}

      {candidateSeats.length > rowWindow ? (
        <button
          type="button"
          data-report-show-all=""
          aria-expanded={showAllSeats}
          onClick={() => setShowAllSeats((current) => !current)}
          className="syn-report-fold-toggle"
        >
          {showAllSeats
            ? t("Show fewer")
            : hiddenSeatCount === 1
              ? t("Show {count} more seat", { count: 1 })
              : t("Show {count} more seats", { count: hiddenSeatCount })}
        </button>
      ) : null}

      {focusMode && foldedHealthyCount > 0 ? (
        <button
          type="button"
          data-report-folded-healthy={foldedHealthyCount}
          aria-expanded={showFoldedHealthy}
          onClick={() => setShowFoldedHealthy((current) => !current)}
          className="syn-report-fold-toggle"
        >
          {showFoldedHealthy ? (
            <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
          )}
          <span>
            {showFoldedHealthy
              ? foldedHealthyCount === 1
                ? t("Hide {count} healthy seat", { count: 1 })
                : t("Hide {count} healthy seats", { count: foldedHealthyCount })
              : foldedHealthyCount === 1
                ? t("{count} healthy seat folded", { count: 1 })
                : t("{count} healthy seats folded", { count: foldedHealthyCount })}
          </span>
        </button>
      ) : null}

      <div data-report-scope="" className="syn-report-scope">
        <span className="syn-section-title">{t("File scope")}</span>
        {report.fileScope.length === 0 ? (
          <span className="syn-report-minor">{t("No changed files reported")}</span>
        ) : (
          <>
            <span className="syn-report-minor">
              {report.fileScope.length === 1
                ? t("{count} file", { count: 1 })
                : t("{count} files", { count: report.fileScope.length })}
            </span>
            <ul className="syn-report-scope-list">
              {visibleScope.map((path) => (
                <li key={path} title={path}>
                  {path}
                </li>
              ))}
              {report.fileScope.length > visibleScope.length ? (
                <li data-quiet="true">
                  {t("+{count} more", { count: report.fileScope.length - visibleScope.length })}
                </li>
              ) : null}
            </ul>
          </>
        )}
      </div>

      <div data-report-actions="" className="syn-report-actions">
        {pinnedCompare !== null ? (
          <button
            type="button"
            data-stage-compare-pinned=""
            disabled={pinnedCompare.keys.length < 2}
            aria-label={`${t("Compare {count} pinned seats", { count: pinnedCompare.keys.length })}${
              pinnedCompare.stale > 0
                ? t(", {count} stale pin ignored", { count: pinnedCompare.stale })
                : ""
            }`}
            onClick={() => onComparePinned(pinnedCompare.keys)}
            className="syn-stage-btn"
          >
            <Columns2 className="h-3 w-3" aria-hidden="true" />
            <span>{t("Compare pinned {count}", { count: pinnedCompare.keys.length })}</span>
            {pinnedCompare.stale > 0 ? (
              <span data-stale-pins={pinnedCompare.stale} className="syn-report-minor">
                · {t("{count} stale", { count: pinnedCompare.stale })}
              </span>
            ) : null}
          </button>
        ) : null}
        {onLocateWave !== null ? (
          <button
            type="button"
            data-stage-locate-wave={wave.waveId}
            aria-label={t("Locate {wave} in Constellation", { wave: waveLabel })}
            onClick={onLocateWave}
            className="syn-stage-btn"
          >
            <Crosshair className="h-3 w-3" aria-hidden="true" />
            <span>{t("Locate wave")}</span>
          </button>
        ) : null}
        {!report.live && report.total > 0 ? (
          <button
            type="button"
            data-stage-save-roster={wave.waveId}
            aria-label={t("Save {wave} as roster", { wave: waveLabel })}
            onClick={onSaveRoster}
            className="syn-stage-btn"
          >
            <Save className="h-3 w-3" aria-hidden="true" />
            <span>{t("Save as roster")}</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

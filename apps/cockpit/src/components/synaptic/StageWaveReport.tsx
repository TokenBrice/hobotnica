import type {
  WireDelegatedVerdict,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Columns2, Crosshair, Save } from "lucide-react";

import { getT, useT, type Translator } from "../../i18n/index.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../../state/fleetReducer.ts";
import { formatWaveLabel } from "../../state/fleetWaveLabel.ts";
import { describeAgentStatus, type AgentStatusDescription } from "../../state/subagentFormat.ts";

type ReportTone = "success" | "working" | "needs" | "failed" | "muted";

export interface WaveReportSeat {
  readonly agent: FleetAgentEntry;
  readonly status: AgentStatusDescription;
  readonly tone: ReportTone;
  /** Blocking seats sort first so the operator reads what needs them before progress. */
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
const PER_SEAT_BAR_LIMIT = 16;
const SEAT_PATH_LIMIT = 3;
const SCOPE_PATH_LIMIT = 8;

function verdictLabel(verdict: WireDelegatedVerdict["verdict"], t: Translator): string {
  switch (verdict) {
    case "approve":
      return t("Approve");
    case "block":
      return t("Block");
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

function isBlockingVerdict(verdict: WireDelegatedVerdict | null): boolean {
  return verdict !== null && (verdict.verdict === "block" || (verdict.blockersCount ?? 0) > 0);
}

/** Pure projection of one wave into the Stage report; counts never mix in other waves. */
export function buildWaveReport(
  wave: FleetWaveGroup,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
  t: Translator = getT("fleet"),
): WaveReport {
  const seats = wave.agents.map((agent, index) => {
    const childShell =
      agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;
    const status = describeAgentStatus(agent, childShell);
    const tone = toneOf(status);
    const verdict = agent.structuredVerdict ?? null;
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
      index,
      seat: {
        agent,
        status,
        tone,
        blocking: tone === "needs" || tone === "failed" || isBlockingVerdict(verdict),
        verdict,
        outcome,
        activity,
        changedPaths: changedPathsOf(agent),
      } satisfies WaveReportSeat,
    };
  });
  const ordered = seats
    .toSorted((a, b) => Number(b.seat.blocking) - Number(a.seat.blocking) || a.index - b.index)
    .map(({ seat }) => seat);
  const count = (tone: ReportTone) => ordered.filter((seat) => seat.tone === tone).length;
  const fileScope = [...new Set(ordered.flatMap((seat) => seat.changedPaths))].toSorted();
  const report = {
    live: ordered.some((seat) => seat.status.isActive || seat.agent.isPaused),
    seats: ordered,
    total: ordered.length,
    done: count("success"),
    running: count("working"),
    needsYou: count("needs"),
    failed: count("failed"),
    stopped: count("muted"),
    blockingVerdicts: ordered.filter((seat) => isBlockingVerdict(seat.verdict)).length,
    missingReports: ordered.filter(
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

function ReportBars({ report }: { readonly report: WaveReport }) {
  if (report.total <= PER_SEAT_BAR_LIMIT) {
    return (
      <div aria-hidden="true" className="syn-report-bars">
        {report.seats.map((seat) => (
          <i key={seat.agent.key} data-tone={seat.tone} />
        ))}
      </div>
    );
  }
  const segments: ReadonlyArray<readonly [ReportTone, number]> = [
    ["needs", report.needsYou],
    ["failed", report.failed],
    ["working", report.running],
    ["success", report.done],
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
  pinnedCompare,
  onInspect,
  onComparePinned,
  onLocateWave,
  onSaveRoster,
}: StageWaveReportProps) {
  const t = useT("fleet");
  const visibleScope = report.fileScope.slice(0, SCOPE_PATH_LIMIT);
  const waveLabel = formatWaveLabel(wave);
  return (
    <section
      aria-label={t("{wave} report", { wave: waveLabel })}
      data-stage-wave-report={wave.waveId}
      data-report-state={report.live ? "live" : "finished"}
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
        </div>
        <ReportBars report={report} />
        <p data-report-summary="" className="syn-report-summary">
          {report.summary}
        </p>
      </header>

      <ol aria-label={t("{wave} outcomes", { wave: waveLabel })} className="syn-report-seats">
        {report.seats.map((seat, index) => {
          const paths = seat.changedPaths.slice(0, SEAT_PATH_LIMIT);
          const extra = seat.changedPaths.length - paths.length;
          return (
            <li key={seat.agent.key}>
              <button
                type="button"
                data-report-seat={seat.agent.key}
                data-tone={seat.tone}
                data-blocking={seat.blocking ? "true" : undefined}
                aria-label={t("Inspect {title}, {status}", {
                  title: seat.agent.title,
                  status: seat.status.label,
                })}
                onClick={() => onInspect(seat.agent)}
                className="syn-report-seat"
              >
                <small className="syn-report-index">{String(index + 1).padStart(2, "0")}</small>
                <span className="syn-report-main">
                  <span className="syn-report-line">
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

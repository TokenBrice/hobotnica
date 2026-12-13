import type {
  WireDelegatedVerdict,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Columns2, Crosshair, Save } from "lucide-react";

import type { FleetAgentEntry, FleetWaveGroup } from "../../state/fleetReducer.ts";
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

const VERDICT_LABEL: Readonly<Record<WireDelegatedVerdict["verdict"], string>> = {
  approve: "Approve",
  block: "Block",
  changes: "Changes",
  warning: "Warning",
  neutral: "Neutral",
};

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
        (agent.activeToolName !== null ? `Running ${agent.activeToolName}` : status.label))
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
  return { ...report, summary: describeWaveReport(report) };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describeWaveReport(report: Omit<WaveReport, "summary">): string {
  const parts: string[] = [];
  if (report.live) {
    if (report.needsYou > 0) parts.push(`${report.needsYou} need you`);
    if (report.failed > 0) parts.push(`${report.failed} failed`);
    parts.push(`${report.running} running`);
    if (report.done > 0) parts.push(`${report.done} done`);
  } else {
    parts.push(
      report.done === report.total
        ? `All ${plural(report.total, "seat")} returned`
        : `${report.done} of ${report.total} returned`,
    );
    if (report.failed > 0) parts.push(`${report.failed} failed`);
    if (report.stopped > 0) parts.push(`${report.stopped} stopped`);
  }
  if (report.blockingVerdicts > 0) {
    parts.push(plural(report.blockingVerdicts, "blocking verdict"));
  }
  if (report.missingReports > 0) parts.push(`${report.missingReports} without a report`);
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
      {seat.status.isTerminal ? "No report yet" : (seat.status.detail ?? seat.status.label)}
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
  const visibleScope = report.fileScope.slice(0, SCOPE_PATH_LIMIT);
  return (
    <section
      aria-label={`${wave.label} report`}
      data-stage-wave-report={wave.waveId}
      data-report-state={report.live ? "live" : "finished"}
      className="syn-report"
    >
      <header className="syn-report-head">
        <div className="syn-report-row">
          <span className="syn-report-k">{report.live ? "Live wave" : "Wave report"}</span>
          <span data-report-tally="" className="syn-report-minor">
            {report.live
              ? `${report.running} of ${report.total} running`
              : `${report.done} of ${report.total} done`}
          </span>
        </div>
        <ReportBars report={report} />
        <p data-report-summary="" className="syn-report-summary">
          {report.summary}
        </p>
      </header>

      <ol aria-label={`${wave.label} outcomes`} className="syn-report-seats">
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
                aria-label={`Inspect ${seat.agent.title}, ${seat.status.label}`}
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
                        {VERDICT_LABEL[seat.verdict.verdict]}
                        {(seat.verdict.blockersCount ?? 0) > 0
                          ? ` · ${plural(seat.verdict.blockersCount!, "blocker")}`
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
        <span className="syn-section-title">File scope</span>
        {report.fileScope.length === 0 ? (
          <span className="syn-report-minor">No changed files reported</span>
        ) : (
          <>
            <span className="syn-report-minor">{plural(report.fileScope.length, "file")}</span>
            <ul className="syn-report-scope-list">
              {visibleScope.map((path) => (
                <li key={path} title={path}>
                  {path}
                </li>
              ))}
              {report.fileScope.length > visibleScope.length ? (
                <li data-quiet="true">+{report.fileScope.length - visibleScope.length} more</li>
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
            aria-label={`Compare ${pinnedCompare.keys.length} pinned seats${
              pinnedCompare.stale > 0 ? `, ${pinnedCompare.stale} stale pin ignored` : ""
            }`}
            onClick={() => onComparePinned(pinnedCompare.keys)}
            className="syn-stage-btn"
          >
            <Columns2 className="h-3 w-3" aria-hidden="true" />
            <span>Compare pinned {pinnedCompare.keys.length}</span>
            {pinnedCompare.stale > 0 ? (
              <span data-stale-pins={pinnedCompare.stale} className="syn-report-minor">
                · {pinnedCompare.stale} stale
              </span>
            ) : null}
          </button>
        ) : null}
        {onLocateWave !== null ? (
          <button
            type="button"
            data-stage-locate-wave={wave.waveId}
            aria-label={`Locate ${wave.label} in Constellation`}
            onClick={onLocateWave}
            className="syn-stage-btn"
          >
            <Crosshair className="h-3 w-3" aria-hidden="true" />
            <span>Locate wave</span>
          </button>
        ) : null}
        {!report.live && report.total > 0 ? (
          <button
            type="button"
            data-stage-save-roster={wave.waveId}
            aria-label={`Save ${wave.label} as roster`}
            onClick={onSaveRoster}
            className="syn-stage-btn"
          >
            <Save className="h-3 w-3" aria-hidden="true" />
            <span>Save as roster</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

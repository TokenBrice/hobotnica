import { AlertTriangle, ArrowRight, X } from "lucide-react";
import type { ReactNode } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import type {
  CouncilConsensusState,
  CouncilRoundDelta,
  CouncilRoundOutcome,
  CouncilRoundSummary,
} from "../../state/councilMatrix.ts";
import {
  formatSeatDisplayLabel,
  formatSeatIdentityBadge,
  type CouncilReportChangeNotice,
} from "../../state/councilSessionCache.ts";
import { truncatePreview } from "../../state/valueHelpers.ts";

export type CouncilVisualStateKind = "blocking" | "failed" | "approval" | "pending" | "completed";

const STATE_SHAPES: Readonly<
  Record<
    CouncilVisualStateKind,
    { readonly shape: string; readonly width: number; readonly path: string }
  >
> = {
  blocking: { shape: "chevron", width: 1.9, path: "M2 8.5L6 4L10 8.5" },
  failed: { shape: "cross", width: 1.8, path: "M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" },
  approval: { shape: "diamond", width: 1.5, path: "M6 1.4L10.6 6L6 10.6L1.4 6ZM5.2 6H6.8" },
  pending: { shape: "hollow", width: 1.4, path: "M2.2 2.2H9.8V9.8H2.2Z" },
  completed: { shape: "tick", width: 5.6, path: "M6 2V10" },
};

/** Distinct non-color shape per state so blocking verdicts, failed runs and approvals never merge. */
export function CouncilStateGlyph({
  kind,
  className = "syn-council-state-glyph",
}: {
  readonly kind: CouncilVisualStateKind;
  readonly className?: string | undefined;
}) {
  const { shape, width, path } = STATE_SHAPES[kind];
  return (
    <svg
      viewBox="0 0 12 12"
      width={11}
      height={11}
      aria-hidden="true"
      focusable="false"
      data-state-shape={shape}
      className={className}
    >
      <path d={path} fill="none" stroke="currentColor" strokeWidth={width} />
    </svg>
  );
}

export interface CouncilOverviewMarkSeat {
  readonly key: string;
  readonly seatIndex: number | null;
  readonly title: string;
  readonly kind: CouncilVisualStateKind;
  readonly selected: boolean;
}

export interface CouncilBlockerJumpItem {
  readonly taskId: string;
  readonly seatKey: string;
  readonly seatIndex: number | null;
  readonly seatTitle: string;
  readonly findingLabel: string;
  readonly selected: boolean;
}

const MAX_INDIVIDUAL_OVERVIEW_MARKS = 64;

/** Cycles through blocking verdicts; the label carries the position. */
export function NextBlockerButton({
  activeIndex,
  total,
  onNext,
}: {
  readonly activeIndex: number;
  readonly total: number;
  readonly onNext: () => void;
}) {
  const t = useT("council");
  if (total === 0) return null;
  return (
    <button
      type="button"
      className="syn-council-next-blocker"
      data-council-next-blocker="true"
      data-council-focus="next"
      onClick={onNext}
    >
      <span>{t("Next blocker")}</span>
      <span className="syn-council-next-blocker-pos">
        {activeIndex >= 0 ? `${activeIndex + 1}/${total}` : String(total)}
      </span>
      <ArrowRight size={13} aria-hidden="true" />
    </button>
  );
}

function OverviewStat({
  kind,
  label,
}: {
  readonly kind: "blocking" | "failed" | "approval";
  readonly label: string;
}) {
  return (
    <span className="syn-council-state-chip" data-overview-stat={kind}>
      <CouncilStateGlyph kind={kind} />
      <span>{label}</span>
    </span>
  );
}

/** Exception counts and named blocking findings; Raw Columns also shows one mark per seat. */
export function CouncilOverviewBar({
  marks,
  showMarks,
  blockers,
  onSelectBlocker,
}: {
  readonly marks: ReadonlyArray<CouncilOverviewMarkSeat>;
  readonly showMarks: boolean;
  readonly blockers: ReadonlyArray<CouncilBlockerJumpItem>;
  readonly onSelectBlocker: (seatKey: string) => void;
}) {
  const t = useT("council");
  const failedCount = marks.filter((mark) => mark.kind === "failed").length;
  const approvalCount = marks.filter((mark) => mark.kind === "approval").length;
  const hasExceptions = blockers.length + failedCount + approvalCount > 0;
  if (marks.length === 0 || (!showMarks && !hasExceptions)) return null;

  const aggregated = marks.length > MAX_INDIVIDUAL_OVERVIEW_MARKS;
  const visibleMarks = aggregated
    ? marks.filter(({ kind, selected }) => selected || (kind !== "pending" && kind !== "completed"))
    : marks;
  const remainingCount = marks.length - visibleMarks.length;

  return (
    <div
      className={`syn-council-overview${showMarks ? " syn-council-overview-compact" : ""}`}
      data-council-overview="true"
    >
      <div className="syn-council-overview-top">
        {showMarks ? (
          <div
            className="syn-council-marks"
            aria-hidden="true"
            data-council-seat-marks="true"
            data-aggregated={aggregated ? "true" : "false"}
          >
            {visibleMarks.map((mark) => (
              <span
                key={mark.key}
                className="syn-council-mark"
                data-mark-kind={mark.kind}
                data-mark-seat-key={mark.key}
                data-seat-index={mark.seatIndex === null ? undefined : String(mark.seatIndex)}
                data-mark-selected={mark.selected ? "true" : undefined}
                title={formatSeatDisplayLabel(mark.seatIndex, mark.title, t)}
              >
                <CouncilStateGlyph kind={mark.kind} className="syn-council-mark-glyph" />
                {mark.seatIndex !== null && (mark.kind === "blocking" || mark.selected) ? (
                  <span className="syn-council-mark-num">{mark.seatIndex}</span>
                ) : null}
              </span>
            ))}
            {remainingCount > 0 ? (
              <span className="syn-council-mark-rest">+{remainingCount}</span>
            ) : null}
          </div>
        ) : null}

        <div className="syn-council-overview-controls">
          {blockers.length > 0 ? (
            <OverviewStat
              kind="blocking"
              label={
                blockers.length === 1
                  ? t("{count} blocking verdict", { count: 1 })
                  : t("{count} blocking verdicts", { count: blockers.length })
              }
            />
          ) : null}
          {failedCount > 0 ? (
            <OverviewStat
              kind="failed"
              label={
                failedCount === 1
                  ? t("{count} failed run", { count: 1 })
                  : t("{count} failed runs", { count: failedCount })
              }
            />
          ) : null}
          {approvalCount > 0 ? (
            <OverviewStat
              kind="approval"
              label={t("{count} awaiting approval", { count: approvalCount })}
            />
          ) : null}
        </div>
      </div>

      {blockers.length > 0 ? (
        <div
          className="syn-council-blocker-list"
          role="group"
          aria-label={t("Blocking verdict controls")}
        >
          {blockers.map((blocker) => {
            const seatBadge = formatSeatIdentityBadge(blocker.seatIndex, t);
            return (
              <button
                key={blocker.seatKey}
                type="button"
                className="syn-council-blocker-chip"
                title={[seatBadge, blocker.seatTitle, blocker.findingLabel]
                  .filter(Boolean)
                  .join(" · ")}
                data-council-blocker-jump={blocker.seatKey}
                data-council-focus={JSON.stringify(["blocker", blocker.taskId])}
                data-council-task={blocker.taskId}
                data-seat-index={blocker.seatIndex === null ? undefined : String(blocker.seatIndex)}
                aria-pressed={blocker.selected}
                onClick={() => onSelectBlocker(blocker.seatKey)}
              >
                <CouncilStateGlyph kind="blocking" />
                {seatBadge !== null ? (
                  <span className="syn-council-blocker-num">{seatBadge}</span>
                ) : null}
                <span className="syn-council-blocker-title">{blocker.seatTitle}</span>
                {blocker.findingLabel ? (
                  <span className="syn-council-blocker-finding">
                    {truncatePreview(blocker.findingLabel, 56)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Factual notice when a previously inspected report changed or is missing. */
export function CouncilChangeNotices({
  notices,
  onDismiss,
}: {
  readonly notices: ReadonlyArray<CouncilReportChangeNotice>;
  readonly onDismiss: () => void;
}) {
  const t = useT("council");
  if (notices.length === 0) return null;
  return (
    <div className="syn-council-notices" role="note" aria-label={t("Report status changes")}>
      <div className="syn-council-notices-body">
        {notices.map((notice) => {
          const seatLabel = formatSeatDisplayLabel(notice.seatIndex, notice.seatTitle, t);
          const message =
            notice.kind === "missing"
              ? t("Previous report for {seat} is no longer available.", { seat: seatLabel })
              : t("Report changed for {seat}. Review the updated evidence.", { seat: seatLabel });
          return (
            <p
              key={`${notice.kind}:${notice.seatId}`}
              className="syn-council-notice-line"
              data-council-change-notice={notice.kind}
              data-notice-seat-id={notice.seatId}
            >
              {message}
            </p>
          );
        })}
      </div>
      <button
        type="button"
        className="syn-council-icon-btn"
        aria-label={t("Dismiss report notice")}
        onClick={onDismiss}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

function formatOutcomeLabel(outcome: CouncilRoundOutcome, t: Translator): string {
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

function formatConsensusLabel(state: CouncilConsensusState, t: Translator): string {
  switch (state) {
    case "full_consensus":
      return t("FULL CONSENSUS");
    case "lone_blocker":
      return t("LONE BLOCKER");
    case "split":
      return t("SPLIT");
    case "majority":
      return t("MAJORITY");
    case "pending":
      return t("PENDING");
    case "insufficient":
      return t("SINGLE SEAT");
  }
}

/** Round verdict with honest consensus status, reported coverage, and blocker jump. */
export function CouncilHeroHeader({
  roundSummary: { counts, outcome, consensusState },
  inline = false,
  children,
}: {
  readonly roundSummary: CouncilRoundSummary;
  readonly inline?: boolean | undefined;
  readonly children?: ReactNode;
}) {
  const t = useT("council");
  return (
    <div
      className={inline ? "syn-council-hero syn-council-hero-inline" : "syn-council-hero"}
      data-council-hero="true"
      data-hero-outcome={outcome}
      data-consensus-state={consensusState}
    >
      <div className="syn-council-hero-main">
        <span className="syn-council-hero-verdict" data-council-hero-verdict={outcome}>
          {formatOutcomeLabel(outcome, t)}
        </span>
        <span
          className="syn-council-consensus-badge syn-council-mono"
          data-council-consensus-badge={consensusState}
        >
          {formatConsensusLabel(consensusState, t)}
        </span>
      </div>

      <div className="syn-council-hero-metrics" data-council-hero-ratio="true">
        <span className="syn-council-ratio-pill" data-ratio-tone="approve">
          {t("{count} APPROVE", { count: counts.approve })}
        </span>
        <span className="syn-council-ratio-pill" data-ratio-tone="changes">
          {t("{count} CHANGES", { count: counts.caution + counts.changes })}
        </span>
        <span className="syn-council-ratio-pill" data-ratio-tone="block">
          {t("{count} BLOCK", { count: counts.block })}
        </span>
        {counts.pending > 0 ? (
          <span className="syn-council-ratio-pill" data-ratio-tone="pending">
            {t("{count} PENDING", { count: counts.pending })}
          </span>
        ) : null}
        {counts.failed > 0 ? (
          <span className="syn-council-ratio-pill" data-ratio-tone="failed">
            {t("{count} FAILED", { count: counts.failed })}
          </span>
        ) : null}
        <span className="syn-council-ratio-pill" data-ratio-tone="reported">
          {t("{ready}/{total} REPORTED", { ready: counts.ready, total: counts.total })}
        </span>
        {children}
      </div>
    </div>
  );
}

export interface CouncilRoundTabItem {
  readonly waveId: string;
  readonly roundNumber: number;
  readonly label: string;
  readonly seatCount: number;
  readonly active: boolean;
}

/** Round switcher; `children` adds wave-merge actions beside the pills. */
export function CouncilRoundPills({
  rounds,
  onSelectRound,
  children,
}: {
  readonly rounds: ReadonlyArray<CouncilRoundTabItem>;
  readonly onSelectRound: (waveId: string) => void;
  readonly children?: ReactNode;
}) {
  const t = useT("council");
  if (rounds.length < 2) return null;
  return (
    <div
      className="syn-council-round-pills"
      role="group"
      aria-label={t("Select council round")}
      data-council-rounds-bar="true"
    >
      {rounds.map((round) => (
        <button
          key={round.waveId}
          type="button"
          className="syn-council-round-pill"
          aria-pressed={round.active}
          data-council-round-pill={round.waveId}
          data-round-number={String(round.roundNumber)}
          title={round.label}
          onClick={() => onSelectRound(round.waveId)}
        >
          <span className="syn-council-round-code">
            {t("R{round}", { round: round.roundNumber })}
          </span>
          <span className="syn-council-round-seats">{round.seatCount}</span>
        </button>
      ))}
      {children}
    </div>
  );
}

export function CouncilDeltaPills({
  roundDelta,
}: {
  readonly roundDelta: CouncilRoundDelta | null;
}) {
  const t = useT("council");
  if (roundDelta === null) return null;
  const { counts, resolvedDeferred } = roundDelta;
  return (
    <div
      className="syn-council-delta-pills"
      data-council-round-delta="true"
      data-resolved-deferred={resolvedDeferred ? "true" : undefined}
    >
      <span className="syn-council-delta-pill" data-delta-kind="resolved">
        {t("{count} RESOLVED", { count: counts.resolved })}
      </span>
      <span className="syn-council-delta-pill" data-delta-kind="persistent">
        {t("{count} PERSISTENT", { count: counts.persistent })}
      </span>
      <span className="syn-council-delta-pill" data-delta-kind="new">
        {t("{count} NEW", { count: counts.newCount })}
      </span>
    </div>
  );
}

export function CouncilResolvedTopics({
  roundDelta,
  previousRoundNumber,
  onSelect,
}: {
  readonly roundDelta: CouncilRoundDelta | null;
  readonly previousRoundNumber: number | null;
  readonly onSelect?: ((topicKey: string) => void) | undefined;
}) {
  const t = useT("council");
  if (roundDelta === null || roundDelta.resolvedTopics.length === 0) return null;
  return (
    <div
      className="syn-council-resolved-bar"
      data-council-resolved-strip="true"
      role="group"
      aria-label={t("Resolved topics from previous round")}
    >
      <span className="syn-council-mono syn-council-resolved-label">
        {previousRoundNumber !== null
          ? t("Resolved since R{round}:", { round: previousRoundNumber })
          : t("Resolved:")}
      </span>
      {roundDelta.resolvedTopics.map((topic) => (
        <button
          key={`${topic.topicKey}:${topic.topicLabel}`}
          type="button"
          className="syn-council-resolved-chip"
          data-resolved-topic-key={topic.topicKey}
          onClick={() => onSelect?.(topic.topicKey)}
        >
          {topic.topicLabel}
        </button>
      ))}
    </div>
  );
}

export interface CouncilWorkingSetCollision {
  readonly path: string;
  readonly seatTitles: ReadonlyArray<string>;
}

export function CouncilOverlaps({
  collisions,
}: {
  readonly collisions: ReadonlyArray<CouncilWorkingSetCollision>;
}) {
  const t = useT("council");
  if (collisions.length === 0) return null;
  return (
    <div
      className="syn-council-overlaps"
      data-compare-working-set-collisions="true"
      aria-label={t("Working-set overlaps")}
    >
      <span className="syn-council-overlaps-label syn-council-mono">
        <AlertTriangle size={12} aria-hidden="true" />
        {t("Shared edits:")}
      </span>
      {collisions.map(({ path, seatTitles }) => (
        <span key={path} className="syn-council-overlap-chip" data-compare-collision-path={path}>
          {path} · {seatTitles.join(", ")}
        </span>
      ))}
    </div>
  );
}

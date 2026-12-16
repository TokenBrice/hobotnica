import { ArrowRight, X } from "lucide-react";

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

/** Distinct non-color shape per state so blocking verdicts, failed runs and approvals never merge. */
export function CouncilStateGlyph({
  kind,
  className = "syn-council-state-glyph",
}: {
  readonly kind: CouncilVisualStateKind;
  readonly className?: string | undefined;
}) {
  switch (kind) {
    case "blocking":
      return (
        <svg
          viewBox="0 0 12 12"
          width={11}
          height={11}
          aria-hidden="true"
          focusable="false"
          data-state-shape="chevron"
          className={className}
        >
          <path
            d="M2 8.5L6 4L10 8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="square"
            strokeLinejoin="miter"
          />
        </svg>
      );
    case "failed":
      return (
        <svg
          viewBox="0 0 12 12"
          width={11}
          height={11}
          aria-hidden="true"
          focusable="false"
          data-state-shape="cross"
          className={className}
        >
          <path
            d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="square"
          />
        </svg>
      );
    case "approval":
      return (
        <svg
          viewBox="0 0 12 12"
          width={11}
          height={11}
          aria-hidden="true"
          focusable="false"
          data-state-shape="diamond"
          className={className}
        >
          <path
            d="M6 1.4L10.6 6L6 10.6L1.4 6Z"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
          />
          <circle cx={6} cy={6} r={1.3} fill="currentColor" />
        </svg>
      );
    case "pending":
      return (
        <svg
          viewBox="0 0 12 12"
          width={11}
          height={11}
          aria-hidden="true"
          focusable="false"
          data-state-shape="hollow"
          className={className}
        >
          <rect
            x={2.2}
            y={2.2}
            width={7.6}
            height={7.6}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.4}
          />
        </svg>
      );
    case "completed":
      return (
        <svg
          viewBox="0 0 12 12"
          width={11}
          height={11}
          aria-hidden="true"
          focusable="false"
          data-state-shape="tick"
          className={className}
        >
          <rect x={3.2} y={2} width={5.6} height={8} fill="currentColor" />
        </svg>
      );
  }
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

/**
 * Header overview: one small non-interactive mark per seat where it fits, paired with
 * Next blocker and named blocking findings as the real interactive controls.
 */
export function CouncilOverviewBar({
  marks,
  blockers,
  failedCount,
  approvalCount,
  activeBlockerIndex,
  onNextBlocker,
  onSelectBlocker,
  compact = false,
  showNextBlocker = true,
  hideMarks = false,
}: {
  readonly marks: ReadonlyArray<CouncilOverviewMarkSeat>;
  readonly blockers: ReadonlyArray<CouncilBlockerJumpItem>;
  readonly failedCount: number;
  readonly approvalCount: number;
  readonly activeBlockerIndex: number;
  readonly onNextBlocker: () => void;
  readonly onSelectBlocker: (seatKey: string) => void;
  readonly compact?: boolean | undefined;
  readonly showNextBlocker?: boolean | undefined;
  readonly hideMarks?: boolean | undefined;
}) {
  const t = useT("council");
  if (marks.length === 0) return null;
  if (hideMarks && blockers.length === 0 && failedCount === 0 && approvalCount === 0) {
    return null;
  }

  const aggregated = marks.length > MAX_INDIVIDUAL_OVERVIEW_MARKS;
  const visibleMarks = aggregated
    ? marks.filter(
        (mark) =>
          mark.kind === "blocking" ||
          mark.kind === "failed" ||
          mark.kind === "approval" ||
          mark.selected,
      )
    : marks;
  const remainingCount = marks.length - visibleMarks.length;

  return (
    <div
      className={`syn-council-overview${compact ? " syn-council-overview-compact" : ""}`}
      data-council-overview="true"
    >
      <div className="syn-council-overview-top">
        {hideMarks ? null : (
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
            {aggregated && remainingCount > 0 ? (
              <span className="syn-council-mark-rest">+{remainingCount}</span>
            ) : null}
          </div>
        )}

        <div className="syn-council-overview-controls">
          {blockers.length > 0 ? (
            <span className="syn-council-state-chip" data-overview-stat="blocking">
              <CouncilStateGlyph kind="blocking" />
              <span>
                {blockers.length === 1
                  ? t("{count} blocking verdict", { count: 1 })
                  : t("{count} blocking verdicts", { count: blockers.length })}
              </span>
            </span>
          ) : null}
          {failedCount > 0 ? (
            <span className="syn-council-state-chip" data-overview-stat="failed">
              <CouncilStateGlyph kind="failed" />
              <span>
                {failedCount === 1
                  ? t("{count} failed run", { count: 1 })
                  : t("{count} failed runs", { count: failedCount })}
              </span>
            </span>
          ) : null}
          {approvalCount > 0 ? (
            <span className="syn-council-state-chip" data-overview-stat="approval">
              <CouncilStateGlyph kind="approval" />
              <span>
                {approvalCount === 1
                  ? t("{count} awaiting approval", { count: 1 })
                  : t("{count} awaiting approval", { count: approvalCount })}
              </span>
            </span>
          ) : null}
          {showNextBlocker && blockers.length > 0 ? (
            <button
              type="button"
              className="syn-council-next-blocker"
              data-council-next-blocker="true"
              data-council-focus="next"
              onClick={onNextBlocker}
            >
              <span>{t("Next blocker")}</span>
              <span className="syn-council-next-blocker-pos">
                {activeBlockerIndex >= 0
                  ? `${activeBlockerIndex + 1}/${blockers.length}`
                  : String(blockers.length)}
              </span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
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

/** Hero round verdict bar using display typography, honest consensus status, and blocker jump. */
export function CouncilHeroHeader({
  roundSummary,
  activeBlockerIndex,
  totalBlockerTargets,
  onNextBlocker,
  inline = false,
}: {
  readonly threadTitle?: string | null | undefined;
  readonly roundSummary: CouncilRoundSummary;
  readonly activeBlockerIndex: number;
  readonly totalBlockerTargets: number;
  readonly onNextBlocker?: (() => void) | undefined;
  readonly inline?: boolean | undefined;
}) {
  const t = useT("council");
  const { counts, outcome, consensusState } = roundSummary;
  const changesAndCaution = counts.caution + counts.changes;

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
          {t("{count} CHANGES", { count: changesAndCaution })}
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
        {totalBlockerTargets > 0 && onNextBlocker ? (
          <button
            type="button"
            className="syn-council-next-blocker"
            data-council-next-blocker="true"
            data-council-focus="next"
            onClick={onNextBlocker}
          >
            <span>{t("Next blocker")}</span>
            <span className="syn-council-next-blocker-pos">
              {activeBlockerIndex >= 0
                ? `${activeBlockerIndex + 1}/${totalBlockerTargets}`
                : String(totalBlockerTargets)}
            </span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        ) : null}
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

/** Multi-round R1 -> R2 progression bar with resolved / persistent / new delta summary. */
export function CouncilRoundProgressionBar({
  rounds,
  roundDelta,
  previousRoundNumber,
  onSelectRound,
  onSelectResolvedTopic,
}: {
  readonly rounds: ReadonlyArray<CouncilRoundTabItem>;
  readonly roundDelta: CouncilRoundDelta | null;
  readonly previousRoundNumber: number | null;
  readonly onSelectRound: (waveId: string) => void;
  readonly onSelectResolvedTopic?: ((topicKey: string) => void) | undefined;
}) {
  const t = useT("council");
  if (rounds.length < 2) return null;

  return (
    <div
      className="syn-council-rounds"
      role="region"
      aria-label={t("Council rounds progression")}
      data-council-rounds-bar="true"
    >
      <div className="syn-council-rounds-row">
        <div
          className="syn-council-round-pills"
          role="group"
          aria-label={t("Select council round")}
        >
          {rounds.map((round, index) => (
            <span key={round.waveId} className="syn-council-round-step">
              {index > 0 ? (
                <ArrowRight size={12} aria-hidden="true" className="syn-council-round-arrow" />
              ) : null}
              <button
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
                <span className="syn-council-round-seats">
                  {round.seatCount === 1
                    ? t("{count} seat", { count: 1 })
                    : t("{count} seats", { count: round.seatCount })}
                </span>
              </button>
            </span>
          ))}
        </div>

        {roundDelta !== null ? (
          <div
            className="syn-council-delta-pills"
            data-council-round-delta="true"
            data-resolved-deferred={roundDelta.resolvedDeferred ? "true" : undefined}
          >
            <span className="syn-council-delta-pill" data-delta-kind="resolved">
              {t("{count} RESOLVED", { count: roundDelta.counts.resolved })}
            </span>
            <span className="syn-council-delta-pill" data-delta-kind="persistent">
              {t("{count} PERSISTENT", { count: roundDelta.counts.persistent })}
            </span>
            <span className="syn-council-delta-pill" data-delta-kind="new">
              {t("{count} NEW", { count: roundDelta.counts.newCount })}
            </span>
          </div>
        ) : null}
      </div>

      {roundDelta !== null && roundDelta.resolvedTopics.length > 0 ? (
        <div
          className="syn-council-resolved-strip"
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
              onClick={() => onSelectResolvedTopic?.(topic.topicKey)}
            >
              {topic.topicLabel}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

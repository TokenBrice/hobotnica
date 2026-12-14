import { useEffect, useRef, useState } from "react";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { ArrowDownToLine, ArrowRight, X } from "lucide-react";

import { useT } from "../../i18n/index.ts";
import { isImeKeyEvent } from "../../state/cockpitHelpers.ts";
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
}: {
  readonly marks: ReadonlyArray<CouncilOverviewMarkSeat>;
  readonly blockers: ReadonlyArray<CouncilBlockerJumpItem>;
  readonly failedCount: number;
  readonly approvalCount: number;
  readonly activeBlockerIndex: number;
  readonly onNextBlocker: () => void;
  readonly onSelectBlocker: (seatKey: string) => void;
  readonly compact?: boolean | undefined;
}) {
  const t = useT("council");
  if (marks.length === 0) return null;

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
          {blockers.length > 0 ? (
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

/** Factual notice when a previously inspected or picked report changed or is missing. */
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
              ? notice.clearedPicksCount > 0
                ? t("Report missing for {seat}. Stale selections were cleared.", {
                    seat: seatLabel,
                  })
                : t("Previous report for {seat} is no longer available.", { seat: seatLabel })
              : notice.clearedPicksCount > 0
                ? t("Report changed for {seat}. Stale selections were cleared.", {
                    seat: seatLabel,
                  })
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

/**
 * Explicit destination/source preview shown before appending findings or a remediation directive
 * to an unsent operator draft. Preserves existing operator text and never auto-sends.
 */
export function CouncilDraftHandoffPreview({
  threadId,
  kind,
  threadTitle,
  paneNumber,
  sourceLabel,
  existingDraftText,
  payload,
  onConfirm,
  onCancel,
}: {
  readonly threadId: string;
  readonly kind: "digest" | "remediation";
  readonly threadTitle: string | null | undefined;
  readonly paneNumber: number | null;
  readonly sourceLabel: string;
  readonly existingDraftText: string;
  readonly payload: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const t = useT("council");
  const location = useCockpitStore((state) => {
    const thread =
      (state.activeThread.threadId === threadId ? state.activeThread.projection?.thread : null) ??
      state.shell.threadsById[threadId];
    if (!thread) return "";
    return [state.shell.projectsById[thread.projectId]?.title, thread.branch]
      .filter(Boolean)
      .join(" / ");
  });
  const [reviewed, setReviewed] = useState(payload);
  const hasChanged = reviewed !== payload;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cancelReview = () => {
    const region = cancelRef.current?.closest("[data-compare-max-columns], [data-thread-id]");
    onCancel();
    queueMicrotask(() =>
      region
        ?.querySelector<HTMLElement>(`[data-handoff-trigger="${kind}"]`)
        ?.focus({ preventScroll: true }),
    );
  };
  useEffect(() => {
    cancelRef.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        isImeKeyEvent(event) ||
        event.repeat ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.metaKey
      )
        return;
      if (!cancelRef.current || cancelRef.current.closest('[inert],[aria-hidden="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      cancelRef.current.click();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, []);
  const destinationName = threadTitle ?? t("This thread");
  const destinationLabel =
    paneNumber !== null
      ? t("Pane {pane} · {thread} draft", {
          pane: String(paneNumber).padStart(2, "0"),
          thread: destinationName,
        })
      : t("{thread} draft", { thread: destinationName });
  const trimmedExisting = existingDraftText.trim();
  const hasExisting = trimmedExisting.length > 0;
  const heading =
    kind === "remediation" ? t("Preview remediation wave draft") : t("Preview findings draft");

  return (
    <section aria-label={heading} data-draft-handoff-preview={kind} className="syn-council-handoff">
      <div className="syn-council-handoff-head">
        <span className="syn-council-mono">{heading}</span>
        <span className="syn-council-handoff-unsent">{t("Unsent")}</span>
      </div>

      <dl className="syn-council-handoff-meta">
        <div>
          <dt className="syn-council-mono">{t("Destination")}</dt>
          <dd data-handoff-destination="">
            {destinationLabel}
            {location ? <div className="syn-council-mono">{location}</div> : null}
          </dd>
        </div>
        <div>
          <dt className="syn-council-mono">{t("Source")}</dt>
          <dd data-handoff-source="">{sourceLabel}</dd>
        </div>
      </dl>

      {hasExisting ? (
        <div className="syn-council-handoff-existing" data-draft-handoff-existing="true">
          <span className="syn-council-mono">{t("Existing draft preserved")}</span>
          <p>{truncatePreview(trimmedExisting, 220)}</p>
        </div>
      ) : null}

      <pre className="syn-council-handoff-payload" data-draft-handoff-payload="true">
        {payload}
      </pre>

      <p className="syn-council-handoff-note">
        {hasExisting
          ? t("Appends after your existing unsent draft. Nothing is sent automatically.")
          : t("Added to the unsent draft only. Nothing is sent automatically.")}
      </p>

      <div className="syn-council-handoff-actions">
        {hasChanged ? (
          <button
            type="button"
            className="syn-council-btn syn-council-btn-rim"
            data-review-changes=""
            onClick={() => setReviewed(payload)}
          >
            {t("Findings changed. Review updated draft")}
          </button>
        ) : (
          <button
            type="button"
            className="syn-council-btn syn-council-btn-primary"
            data-draft-handoff-confirm="true"
            disabled={payload.trim().length === 0}
            onClick={onConfirm}
          >
            <ArrowDownToLine size={14} aria-hidden="true" />
            {t("Confirm & add to draft")}
          </button>
        )}
        <button
          ref={cancelRef}
          type="button"
          className="syn-council-ghost-btn"
          data-draft-handoff-cancel="true"
          onClick={cancelReview}
        >
          {t("Cancel")}
        </button>
      </div>
    </section>
  );
}

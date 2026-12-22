import { X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { useT } from "../../i18n/index.ts";
import { formatCouncilTopicLabel, type CouncilMatrixTopicRow } from "../../state/councilMatrix.ts";
import {
  CouncilSeatRow,
  DeltaBadge,
  RawColumnsButton,
  SeverityPill,
  TopicEvidence,
  type CouncilViewContext,
} from "./CouncilEvidence.tsx";

export function CouncilReadingDesk({
  context,
  row,
  scrollRef,
  onClose,
}: {
  readonly context: CouncilViewContext;
  readonly row: CouncilMatrixTopicRow | null;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly onClose: () => void;
}) {
  const t = useT("council");
  const deskRef = useRef<HTMLElement>(null);
  const topicKey = row?.topicKey ?? null;
  const { seats } = context.matrix;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- narrow panes stack the desk under the board, so opening a topic must bring it into view
  useLayoutEffect(() => {
    if (topicKey !== null) deskRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [topicKey]);

  return (
    <aside
      ref={deskRef}
      aria-label={t("Multi-seat reading desk")}
      data-council-reading-desk="true"
      className="syn-council-panel syn-council-desk syn-surface-rim"
    >
      <div className="syn-council-desk-header">
        <div className="syn-council-desk-eyebrow syn-council-mono">
          <span>{t("Multi-seat reading desk")}</span>
          <span className="syn-council-evidence-actions">
            {row ? <RawColumnsButton context={context} row={row} /> : null}
            <button
              type="button"
              className="syn-council-icon-btn"
              data-close-reading-desk="true"
              aria-label={t("Close reading desk")}
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        </div>
        {row ? (
          <div className="syn-council-desk-title-row">
            <h3 className="syn-council-desk-title" data-desk-topic-key={row.topicKey}>
              {formatCouncilTopicLabel(row.topicKey, row.topicLabel, t)}
            </h3>
            <SeverityPill severity={row.highestSeverity} />
            <DeltaBadge topicKey={row.topicKey} roundDelta={context.roundDelta} />
          </div>
        ) : null}
      </div>

      <div ref={scrollRef} className="syn-council-desk-body">
        {row !== null ? (
          <TopicEvidence key={row.topicKey} context={context} row={row} />
        ) : (
          <CouncilEmptyFindings context={context} seats={seats} />
        )}
      </div>
    </aside>
  );
}

export function CouncilEmptyFindings({
  context,
  seats,
}: {
  readonly context: CouncilViewContext;
  readonly seats: CouncilViewContext["matrix"]["seats"];
}) {
  const t = useT("council");
  return (
    <div className="syn-council-desk-section" data-reading-desk-section="seats">
      <p className="syn-council-empty">{t("No findings to align yet.")}</p>
      <ul className="syn-council-silent-list">
        {seats.map((seat) => (
          <CouncilSeatRow key={seat.key} context={context} seat={seat} topicKey={null} />
        ))}
      </ul>
    </div>
  );
}

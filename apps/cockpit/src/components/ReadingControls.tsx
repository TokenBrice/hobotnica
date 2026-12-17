import { ArrowDown, Check, Terminal } from "lucide-react";
import { useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { checkpoint, type ThreadChanges } from "../state/threadReading.ts";
import type { UseFollowBottomResult } from "../state/useFollowBottom.ts";
import { changeDescription } from "./threadChanges.ts";

export function ReadingMarker({
  id,
  changes,
}: {
  readonly id: string;
  readonly changes: ThreadChanges;
}) {
  const t = useT("timeline");
  return (
    <div className="reading-marker" data-change-marker="" tabIndex={-1}>
      <Terminal size={15} aria-hidden="true" />
      <span>
        {changeDescription(changes, t)}
        {changes.partial ? " · " + t("Earlier changes outside loaded history") : null}
      </span>
      <button
        type="button"
        aria-label={t("Clear change marker")}
        title={t("Clear change marker")}
        onClick={(event) => {
          event.currentTarget
            .closest<HTMLElement>('[role="region"]')
            ?.focus({ preventScroll: true });
          const state = useCockpitStore.getState();
          const rows = rootSession(state, id).projection?.visibleTurnItems;
          state.setThreadReading(id, { away: rows ? checkpoint(rows, Date.now()) : undefined });
        }}
      >
        <Check size={15} />
      </button>
    </div>
  );
}

type ControlsProps = {
  readonly changes: ThreadChanges | null;
  readonly follow: UseFollowBottomResult;
};

export function ReadingControls({ changes, follow }: ControlsProps) {
  const t = useT("timeline");
  const { scrollerRef, jumpToLatest, hasNewActivity, showJumpLatest } = follow;

  if (!showJumpLatest) return null;
  const replies = changes?.replies ?? 0;
  const jumpLabel = t("Jump to latest");
  const latestLabel = hasNewActivity
    ? replies && !changes?.partial
      ? t(replies === 1 ? "{count} new reply" : "{count} new replies", { count: replies })
      : t("New activity")
    : jumpLabel;
  const latestAriaLabel =
    latestLabel === jumpLabel ? jumpLabel : t("{label}: Jump to latest", { label: latestLabel });
  return (
    <div className="reading-controls">
      <div className="reading-actions">
        <button
          type="button"
          data-jump-latest=""
          aria-label={latestAriaLabel}
          onClick={() => {
            jumpToLatest();
            scrollerRef.current?.focus({ preventScroll: true });
          }}
        >
          <ArrowDown size={14} />
          {latestLabel}
        </button>
      </div>
    </div>
  );
}

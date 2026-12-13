import { ArrowDown, Bookmark, Check, History, Terminal, X } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { findAnchorElement } from "../state/passageAnchor.ts";
import { useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { checkpoint, type ThreadChanges } from "../state/threadReading.ts";
import type { UseFollowBottomResult } from "../state/useFollowBottom.ts";
import { changeDescription, formatClock } from "./threadChanges.ts";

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
  readonly id: string;
  readonly changes: ThreadChanges | null;
  readonly markerMounted: boolean;
  readonly follow: UseFollowBottomResult;
  readonly showAll: () => void;
  readonly loadEarlier: (() => void) | undefined;
  readonly loading: boolean;
  readonly timeOf: (key: string) => number | undefined;
};

export function ReadingControls({
  id,
  changes,
  markerMounted,
  follow,
  showAll,
  loadEarlier,
  loading,
  timeOf,
}: ControlsProps) {
  const t = useT("timeline");
  const {
    scrollerRef,
    contentRef,
    jumpToLatest,
    hasNewActivity,
    showJumpLatest,
    capturePassage,
    restorePassage,
    releaseFollow,
  } = follow;
  const passage = useCockpitStore((s) => s.readingByThreadId[id]?.passage);
  const update = useCockpitStore((s) => s.setThreadReading);
  const [missing, setMissing] = useState(false);
  const [visibleMark, setVisibleMark] = useState<string | null>(null);
  const firstKey = changes?.firstKey;
  const canJumpToChange = firstKey !== undefined && (!markerMounted || visibleMark !== firstKey);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- a short thread with the marker already visible needs no floating shortcut
  useLayoutEffect(() => {
    if (!markerMounted || !firstKey || typeof IntersectionObserver === "undefined") return;
    const target = contentRef.current?.querySelector("[data-change-marker]");
    const root = scrollerRef.current;
    if (!root || !target) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.target === target) setVisibleMark(entry.isIntersecting ? firstKey : null);
      },
      { root, rootMargin: "0px 0px -36px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [firstKey, markerMounted, contentRef, scrollerRef]);

  const savePlace = () => {
    if (!passage && showJumpLatest) {
      const anchor = capturePassage();
      if (anchor) update(id, { passage: { anchor, at: timeOf(anchor.itemKey) ?? Date.now() } });
    }
  };
  const move = (what: "first" | "back") => {
    if (what === "first") savePlace();
    // Reveal any windowed-out rows before reading their geometry in the same event.
    flushSync(showAll);
    const el = scrollerRef.current;
    if (!el) return;
    if (what === "first") {
      const line = contentRef.current?.querySelector<HTMLElement>("[data-change-marker]");
      if (!line) return;
      releaseFollow();
      el.scrollTop += line.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
      line.focus({ preventScroll: true });
      return;
    }
    if (!passage) return;
    const restored = restorePassage(passage.anchor);
    setMissing(!restored);
    if (restored) {
      update(id, { passage: undefined });
      el.focus({ preventScroll: true });
    }
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- annotate just the saved DOM row without rebuilding the settled timeline batches
  useLayoutEffect(() => {
    if (!passage) return;
    const row = contentRef.current && findAnchorElement(contentRef.current, passage.anchor.itemKey);
    row?.setAttribute("data-return-passage", "");
    return () => row?.removeAttribute("data-return-passage");
  }, [passage, contentRef]);

  if (!showJumpLatest && !passage && !canJumpToChange) return null;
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
      {missing && passage ? (
        <div className="reading-missing" role="status">
          {t("Passage unavailable in loaded history")}
          {loadEarlier ? (
            <button type="button" disabled={loading} onClick={loadEarlier}>
              <History size={13} />
              {loading ? t("Loading earlier history...") : t("Load earlier history")}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="reading-actions">
        {passage ? (
          <>
            <button type="button" data-passage-return="" onClick={() => move("back")}>
              <Bookmark size={13} />
              {t("Back to {time}", { time: formatClock(passage.at) })}
            </button>
            <button
              type="button"
              aria-label={t("Forget return passage")}
              title={t("Forget return passage")}
              onClick={() => {
                setMissing(false);
                update(id, { passage: undefined });
              }}
            >
              <X size={13} />
            </button>
          </>
        ) : null}
        {canJumpToChange && changes ? (
          <button
            type="button"
            data-first-change=""
            onClick={() => move("first")}
            title={changeDescription(changes, t)}
          >
            <Terminal size={14} />
            {t("First change")}
          </button>
        ) : null}
        {showJumpLatest ? (
          <button
            type="button"
            data-jump-latest=""
            aria-label={latestAriaLabel}
            onClick={() => {
              savePlace();
              jumpToLatest();
              scrollerRef.current?.focus({ preventScroll: true });
            }}
          >
            <ArrowDown size={14} />
            {latestLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}

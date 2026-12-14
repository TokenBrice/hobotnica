import {
  ArrowDown,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  History,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { findAnchorElement } from "../state/passageAnchor.ts";
import { useT } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { checkpoint, type ThreadChanges } from "../state/threadReading.ts";
import type { UseFollowBottomResult } from "../state/useFollowBottom.ts";
import { changeDescription, formatClock } from "./threadChanges.ts";

function isEditableElement(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node instanceof HTMLElement && node.isContentEditable) return true;
  return node.closest("[contenteditable]") !== null;
}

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
  readonly turnKeys: ReadonlyArray<string>;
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
  turnKeys,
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
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const lastJumpScrollTopRef = useRef<number | null>(null);
  const firstKey = changes?.firstKey;
  const canJumpToChange = firstKey !== undefined && (!markerMounted || visibleMark !== firstKey);
  const showTurnNav = turnKeys.length >= 2;
  const resolvedTurnIndex =
    activeTurnKey !== null ? turnKeys.indexOf(activeTurnKey) : turnKeys.length - 1;
  const currentTurnIndex =
    turnKeys.length === 0 ? 0 : resolvedTurnIndex >= 0 ? resolvedTurnIndex : turnKeys.length - 1;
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

  const turnKeysRef = useRef(turnKeys);

  const jumpToTurn = useCallback(
    (nextIndex: number, options?: { readonly focusRow?: boolean }): boolean => {
      if (turnKeys.length < 2) return false;
      if (nextIndex < 0 || nextIndex >= turnKeys.length || nextIndex === currentTurnIndex) {
        return false;
      }
      const targetKey = turnKeys[nextIndex];
      if (!targetKey) return false;
      flushSync(showAll);
      const el = scrollerRef.current;
      const content = contentRef.current;
      if (!el || !content) return false;
      const turnRow = findAnchorElement(content, targetKey);
      if (!(turnRow instanceof HTMLElement)) return false;
      releaseFollow();
      setActiveTurnKey(targetKey);
      const nextTop = Math.max(
        0,
        el.scrollTop + turnRow.getBoundingClientRect().top - el.getBoundingClientRect().top - 16,
      );
      el.scrollTop = nextTop;
      lastJumpScrollTopRef.current = el.scrollTop;
      if (options?.focusRow === true) {
        turnRow.focus({ preventScroll: true });
      }
      return true;
    },
    [contentRef, currentTurnIndex, releaseFollow, scrollerRef, showAll, turnKeys],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- coalesces scroll and geometry observer reads into one rAF so Turn n/N stays synced on scroll, restoration, and reflow
  useEffect(() => {
    if (!showTurnNav) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame: number | null = null;
    const measureCurrentTurn = () => {
      frame = null;
      const keys = turnKeysRef.current;
      const el = scrollerRef.current;
      const content = contentRef.current;
      if (!el || !content || keys.length < 2) return;
      const jumpTop = lastJumpScrollTopRef.current;
      if (jumpTop !== null) {
        lastJumpScrollTopRef.current = null;
        if (Math.abs(el.scrollTop - jumpTop) <= 2) return;
      }
      const scrollerRect = el.getBoundingClientRect();
      if (scrollerRect.height <= 0) return;
      const commitTurnAnchor = (nextAnchor: string) => {
        setActiveTurnKey((prev) => {
          const resolved = prev !== null && keys.includes(prev) ? prev : (keys.at(-1) ?? null);
          return resolved === nextAnchor ? prev : nextAnchor;
        });
      };
      if (
        el.scrollHeight > el.clientHeight &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= 4
      ) {
        const lastKey = keys.at(-1) ?? null;
        if (lastKey !== null) commitTurnAnchor(lastKey);
        return;
      }
      const turnNodes = content.querySelectorAll<HTMLElement>('[data-message-role="user"]');
      if (turnNodes.length === 0) return;
      const probeY = scrollerRect.top + Math.min(80, scrollerRect.height * 0.25);
      let pickedAnchor: string | null = null;
      let firstAnchor: string | null = null;
      let hasGeometry = false;
      for (const node of turnNodes) {
        const anchorEl = node.closest<HTMLElement>("[data-scroll-anchor]") ?? node;
        const anchor = anchorEl.dataset.scrollAnchor;
        if (!anchor) continue;
        firstAnchor ??= anchor;
        const rect = anchorEl.getBoundingClientRect();
        if (rect.height > 0 || rect.top !== scrollerRect.top) hasGeometry = true;
        if (rect.top <= probeY) pickedAnchor = anchor;
      }
      if (!hasGeometry) return;
      const targetAnchor = pickedAnchor ?? firstAnchor;
      if (targetAnchor !== null) commitTurnAnchor(targetAnchor);
    };
    const scheduleMeasure = () => {
      if (frame !== null) return;
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(measureCurrentTurn);
      } else {
        measureCurrentTurn();
      }
    };
    scroller.addEventListener("scroll", scheduleMeasure, { passive: true });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(scheduleMeasure);
      resizeObserver.observe(scroller);
      if (contentRef.current) resizeObserver.observe(contentRef.current);
    }
    scheduleMeasure();
    return () => {
      scroller.removeEventListener("scroll", scheduleMeasure);
      resizeObserver?.disconnect();
      if (frame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame);
      }
    };
  }, [contentRef, scrollerRef, showTurnNav]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-syncs Turn n/N when restored or prepended turns change the turn list without emitting a scroll event
  useEffect(() => {
    turnKeysRef.current = turnKeys;
    if (!showTurnNav) return;
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    const run = () => {
      const scrollerRect = scroller.getBoundingClientRect();
      if (scrollerRect.height <= 0) return;
      if (
        scroller.scrollHeight > scroller.clientHeight &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4
      ) {
        const lastKey = turnKeys.at(-1) ?? null;
        if (lastKey !== null) {
          setActiveTurnKey((prev) => {
            const resolved =
              prev !== null && turnKeys.includes(prev) ? prev : (turnKeys.at(-1) ?? null);
            return resolved === lastKey ? prev : lastKey;
          });
        }
        return;
      }
      const turnNodes = content.querySelectorAll<HTMLElement>('[data-message-role="user"]');
      if (turnNodes.length === 0) return;
      const probeY = scrollerRect.top + Math.min(80, scrollerRect.height * 0.25);
      let pickedAnchor: string | null = null;
      let firstAnchor: string | null = null;
      let hasGeometry = false;
      for (const node of turnNodes) {
        const anchorEl = node.closest<HTMLElement>("[data-scroll-anchor]") ?? node;
        const anchor = anchorEl.dataset.scrollAnchor;
        if (!anchor) continue;
        firstAnchor ??= anchor;
        const rect = anchorEl.getBoundingClientRect();
        if (rect.height > 0 || rect.top !== scrollerRect.top) hasGeometry = true;
        if (rect.top <= probeY) pickedAnchor = anchor;
      }
      if (!hasGeometry) return;
      const targetAnchor = pickedAnchor ?? firstAnchor;
      if (targetAnchor !== null) {
        setActiveTurnKey((prev) => {
          const resolved =
            prev !== null && turnKeys.includes(prev) ? prev : (turnKeys.at(-1) ?? null);
          return resolved === targetAnchor ? prev : targetAnchor;
        });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(run);
      return () => cancelAnimationFrame(frame);
    }
    run();
  }, [contentRef, scrollerRef, showTurnNav, turnKeys]);

  useEffect(() => {
    if (!showTurnNav) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (event.key !== "[" && event.key !== "]") return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
      const timelineEl =
        scrollerRef.current?.closest<HTMLElement>("[data-thread-timeline]") ?? null;
      if (!timelineEl) return;
      const openDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (openDialog !== null && !openDialog.contains(timelineEl)) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const pane = timelineEl.closest<HTMLElement>("[data-chat-pane]");
      if (pane !== null) {
        const targetPane = targetEl?.closest<HTMLElement>("[data-chat-pane]") ?? null;
        if (targetPane !== null && targetPane !== pane) return;
        if (targetPane === null && pane.getAttribute("data-pane-active") === "false") return;
      } else if (targetEl !== null) {
        const targetTimeline = targetEl.closest<HTMLElement>("[data-thread-timeline]");
        if (targetTimeline !== null && targetTimeline !== timelineEl) return;
      }
      const nextIndex = event.key === "[" ? currentTurnIndex - 1 : currentTurnIndex + 1;
      if (nextIndex < 0 || nextIndex >= turnKeys.length) return;
      if (jumpToTurn(nextIndex, { focusRow: true })) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentTurnIndex, jumpToTurn, scrollerRef, showTurnNav, turnKeys.length]);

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

  if (!showJumpLatest && !passage && !canJumpToChange && !showTurnNav) return null;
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
        {showTurnNav ? (
          <div className="reading-turn-nav" data-turn-nav="">
            <button
              type="button"
              data-turn-prev=""
              disabled={currentTurnIndex <= 0}
              aria-label={t("Previous turn ([)")}
              title={t("Previous turn ([)")}
              onClick={() => jumpToTurn(currentTurnIndex - 1)}
            >
              <ChevronUp size={13} aria-hidden="true" />
            </button>
            <span className="reading-turn-readout" data-turn-readout="" aria-live="polite">
              {t("Turn {current}/{total}", {
                current: currentTurnIndex + 1,
                total: turnKeys.length,
              })}
            </span>
            <button
              type="button"
              data-turn-next=""
              disabled={currentTurnIndex >= turnKeys.length - 1}
              aria-label={t("Next turn (])")}
              title={t("Next turn (])")}
              onClick={() => jumpToTurn(currentTurnIndex + 1)}
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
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
              if (turnKeys.length > 0) setActiveTurnKey(turnKeys.at(-1) ?? null);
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

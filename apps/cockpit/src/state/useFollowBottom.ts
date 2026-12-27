import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { registerAttentionScroll } from "./attentionScroll.ts";
import type { AttentionScrollRestore } from "./cockpitStore.ts";
import {
  capturePassageAnchor,
  computePassageScrollDelta,
  findAnchorElement,
  isScrollerHidden,
  measureContentWidth,
  resolvePassageScrollDelta,
  toScrollAnchor,
  type PassageAnchor,
  type PassageBlockAnchor,
  type ScrollAnchor,
} from "./passageAnchor.ts";

export type { PassageAnchor, PassageBlockAnchor, ScrollAnchor };

export interface PersistedScrollPosition {
  readonly scrollTop: number;
  readonly followBottom: boolean;
  readonly anchor?: ScrollAnchor;
}

export interface UseFollowBottomOptions {
  readonly scopeKey?: string;
  readonly contentSignature?: string;
  readonly topSignature?: string;
  readonly ready?: boolean;
  readonly attentionScope?: string;
  readonly restoreAnchor?: ScrollAnchor | undefined;
  readonly scrollRestore?: AttentionScrollRestore | undefined;
  readonly onCancelRestore?: (() => void) | undefined;
  readonly onScrollRestored?: (restore: AttentionScrollRestore) => void;
  readonly followEpsilonPx?: number;
  readonly jumpThresholdPx?: number;
  readonly persistDebounceMs?: number;
  readonly readPersistedScroll?: (scopeKey: string) => PersistedScrollPosition | null;
  readonly onPersistScroll?: (scopeKey: string, position: PersistedScrollPosition) => void;
  readonly onMeasure?: (scroller: HTMLDivElement) => void;
  /** Upward scrolling came near the top. Returns whether it started loading an earlier page. */
  readonly onNearTop?: (atTop: boolean) => boolean;
}

export interface UseFollowBottomResult {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly showJumpLatest: boolean;
  readonly hasNewActivity: boolean;
  readonly handleScroll: () => void;
  readonly handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly jumpToLatest: () => void;
  readonly capturePassage: () => PassageAnchor | null;
  readonly restorePassage: (anchor: PassageAnchor) => boolean;
  readonly flushPendingScrollPersist: () => void;
  readonly captureScrollBaseline: () => void;
  readonly releaseFollow: () => void;
}

const DEFAULT_FOLLOW_EPSILON_PX = 4;
const DEFAULT_JUMP_THRESHOLD_PX = 160;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const REACHED_TOP_THRESHOLD_PX = 4;
const PREFETCH_VIEWPORTS = 1.25;
const PREFETCH_MIN_PX = 700;
// Short content would otherwise prefetch on the first upward tick.
const PREFETCH_MAX_SCROLL_RATIO = 0.65;
const PREFETCH_AGAIN_VIEWPORTS = 0.75;
const PREFETCH_AGAIN_MIN_PX = 500;
const MAX_CONSECUTIVE_PREFETCHES = 4;
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

function prefetchDistance(el: HTMLElement): number {
  return Math.min(
    Math.max(el.clientHeight * PREFETCH_VIEWPORTS, PREFETCH_MIN_PX),
    (el.scrollHeight - el.clientHeight) * PREFETCH_MAX_SCROLL_RATIO,
  );
}

function toPersistedScrollPosition(position: PersistedScrollPosition): PersistedScrollPosition {
  return position.anchor === undefined
    ? { scrollTop: position.scrollTop, followBottom: position.followBottom }
    : {
        scrollTop: position.scrollTop,
        followBottom: position.followBottom,
        anchor: toScrollAnchor(position.anchor),
      };
}

// A wheel or touch over a nested scroller (code block, diff) scrolls that element, not the stream.
function nestedScrollerCanScroll(
  target: EventTarget | null,
  scroller: HTMLElement,
  upward: boolean,
): boolean {
  for (
    let el = target instanceof Element ? target : null;
    el !== null && el !== scroller;
    el = el.parentElement
  ) {
    if (el.scrollHeight <= el.clientHeight) continue;
    if (upward ? el.scrollTop <= 0 : el.scrollTop + el.clientHeight >= el.scrollHeight) continue;
    const { overflowY } = getComputedStyle(el);
    if (overflowY === "auto" || overflowY === "scroll") return true;
  }
  return false;
}

export function useFollowBottom(options: UseFollowBottomOptions = {}): UseFollowBottomResult {
  const {
    scopeKey = "default",
    contentSignature = "",
    topSignature = "",
    ready = true,
    attentionScope,
    restoreAnchor,
    scrollRestore,
    onScrollRestored,
    onCancelRestore,
    followEpsilonPx = DEFAULT_FOLLOW_EPSILON_PX,
    jumpThresholdPx = DEFAULT_JUMP_THRESHOLD_PX,
    persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS,
    readPersistedScroll,
    onPersistScroll,
    onMeasure,
    onNearTop,
  } = options;

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrollStateRef = useRef({
    scrollTop: 0,
    isFollowingBottom: true,
    lastScrollHeight: 0,
  });
  const restoredForScopeRef = useRef<string | null>(null);
  const appliedScrollRestore = useRef<AttentionScrollRestore | undefined>(undefined);
  const lastContentSignatureRef = useRef("");
  const lastTopSignatureRef = useRef("");
  const heldAnchorRef = useRef<PassageAnchor | null>(null);
  const lastReadingAnchorRef = useRef<PassageAnchor | null>(null);
  const lastAnchorElRef = useRef<{ readonly itemKey: string; readonly element: Element } | null>(
    null,
  );
  const lastMeasuredWidthRef = useRef(0);
  const hiddenByActivityRef = useRef(false);
  const wasHiddenInResizeRef = useRef(false);
  const wasVisibleInResizeRef = useRef(false);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);
  const showJumpLatestRef = useRef(false);
  const hasNewActivityRef = useRef(false);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPersistRef = useRef<{
    readonly scopeKey: string;
    readonly position: PersistedScrollPosition;
  } | null>(null);

  const readPersistedScrollRef = useRef(readPersistedScroll);
  const onPersistScrollRef = useRef(onPersistScroll);
  const cancelRestoreRef = useRef(onCancelRestore);
  const onMeasureRef = useRef(onMeasure);
  const onNearTopRef = useRef(onNearTop);
  /** Pages loaded in a row for one upward scroll; 0 once the reader turns back. */
  const prefetchesRef = useRef(0);
  const prefetchFrameRef = useRef<number | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest optional callbacks available to ResizeObserver, pagehide, and layout handlers without re-subscribing
  useLayoutEffect(() => {
    readPersistedScrollRef.current = readPersistedScroll;
    onPersistScrollRef.current = onPersistScroll;
    cancelRestoreRef.current = onCancelRestore;
    onMeasureRef.current = onMeasure;
    onNearTopRef.current = onNearTop;
  }, [onCancelRestore, onMeasure, onNearTop, onPersistScroll, readPersistedScroll]);

  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const [hasNewActivity, setHasNewActivity] = useState(false);

  const syncJumpLatestState = useCallback((shouldShow: boolean) => {
    if (showJumpLatestRef.current !== shouldShow) {
      showJumpLatestRef.current = shouldShow;
      setShowJumpLatest(shouldShow);
    }
  }, []);

  const syncNewActivityState = useCallback((next: boolean) => {
    if (hasNewActivityRef.current !== next) {
      hasNewActivityRef.current = next;
      setHasNewActivity(next);
    }
  }, []);

  const reportNearTop = useCallback((el: HTMLDivElement, prefetches = 1) => {
    const started = onNearTopRef.current?.(el.scrollTop <= REACHED_TOP_THRESHOLD_PX) === true;
    if (started) prefetchesRef.current = prefetches;
    return started;
  }, []);

  // At the very top an upward gesture moves nothing, so no scroll event reports it.
  const reportUpwardIntent = useCallback(
    (el: HTMLDivElement) => {
      if (ready && el.scrollTop <= 1) reportNearTop(el);
    },
    [ready, reportNearTop],
  );

  // A page can add little height, such as work that folds into one row. Keep going for a reader
  // who is still near the top, once the new rows are laid out.
  const continuePrefetch = useCallback(() => {
    if (prefetchesRef.current === 0 || prefetchFrameRef.current !== null) return;
    prefetchFrameRef.current = requestAnimationFrame(() => {
      prefetchFrameRef.current = null;
      const el = scrollerRef.current;
      const count = prefetchesRef.current;
      const wantsMore =
        el !== null &&
        !isScrollerHidden(el) &&
        !scrollStateRef.current.isFollowingBottom &&
        count > 0 &&
        count < MAX_CONSECUTIVE_PREFETCHES &&
        el.scrollTop <= Math.max(el.clientHeight * PREFETCH_AGAIN_VIEWPORTS, PREFETCH_AGAIN_MIN_PX);
      if (!wantsMore || !reportNearTop(el, count + 1)) prefetchesRef.current = 0;
    });
  }, [reportNearTop]);

  const prefetchScopeRef = useRef(scopeKey);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels a pending browser requestAnimationFrame handle on thread switch and unmount
  useEffect(() => {
    prefetchScopeRef.current = scopeKey;
    return () => {
      prefetchesRef.current = 0;
      if (prefetchFrameRef.current !== null) cancelAnimationFrame(prefetchFrameRef.current);
      prefetchFrameRef.current = null;
    };
  }, [scopeKey]);

  // Remembers our own scrollTop writes so their async scroll events are not mistaken for user intent.
  const writeScrollTop = useCallback((el: HTMLDivElement, top: number) => {
    const nextTop = Math.max(0, top);
    const before = Math.round(el.scrollTop);
    el.scrollTop = nextTop;
    const after = Math.round(el.scrollTop);
    // WebKit can clamp an earlier write during reflow and send one scroll event for both writes.
    if (after !== before || lastProgrammaticScrollTopRef.current !== null)
      lastProgrammaticScrollTopRef.current = after;
  }, []);

  const pinToBottom = useCallback(
    (el: HTMLDivElement) => {
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      writeScrollTop(el, bottomTop);
      scrollStateRef.current = {
        scrollTop: bottomTop,
        isFollowingBottom: true,
        lastScrollHeight: el.scrollHeight,
      };
    },
    [writeScrollTop],
  );

  const resolveAnchorElement = useCallback(
    (content: HTMLElement, itemKey: string): Element | null => {
      const cached = lastAnchorElRef.current;
      if (
        cached !== null &&
        cached.itemKey === itemKey &&
        cached.element.isConnected &&
        content.contains(cached.element) &&
        cached.element.getAttribute("data-scroll-anchor") === itemKey
      ) {
        return cached.element;
      }
      const found = findAnchorElement(content, itemKey);
      lastAnchorElRef.current = found === null ? null : { itemKey, element: found };
      return found;
    },
    [],
  );

  const reapplyHeldAnchor = useCallback(
    (el: HTMLDivElement, anchor: PassageAnchor | null = heldAnchorRef.current) => {
      const content = contentRef.current;
      if (anchor === null || content === null || isScrollerHidden(el)) return false;
      const anchorEl = resolveAnchorElement(content, anchor.itemKey);
      if (anchorEl === null) {
        if (anchor === heldAnchorRef.current) heldAnchorRef.current = null;
        if (anchor === lastReadingAnchorRef.current) lastReadingAnchorRef.current = null;
        return false;
      }
      const delta = computePassageScrollDelta(el, content, anchorEl, anchor);
      if (Math.abs(delta) >= 1) writeScrollTop(el, el.scrollTop + delta);
      scrollStateRef.current.scrollTop = el.scrollTop;
      return true;
    },
    [resolveAnchorElement, writeScrollTop],
  );

  const flushPendingScrollPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const pending = pendingPersistRef.current;
    if (pending !== null) {
      pendingPersistRef.current = null;
      onPersistScrollRef.current?.(pending.scopeKey, toPersistedScrollPosition(pending.position));
    }
  }, []);

  const schedulePersist = useCallback(
    (position: PersistedScrollPosition) => {
      if (!onPersistScrollRef.current) return;
      pendingPersistRef.current = { scopeKey, position: toPersistedScrollPosition(position) };
      if (persistTimerRef.current !== null) clearTimeout(persistTimerRef.current);
      persistTimerRef.current = setTimeout(() => {
        flushPendingScrollPersist();
      }, persistDebounceMs);
    },
    [flushPendingScrollPersist, persistDebounceMs, scopeKey],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- flushes debounced scroll position on window pagehide, scope switch, and unmount
  useEffect(() => {
    const handlePageHide = () => {
      flushPendingScrollPersist();
    };
    globalThis.window?.addEventListener("pagehide", handlePageHide);
    return () => {
      globalThis.window?.removeEventListener("pagehide", handlePageHide);
      if (pendingPersistRef.current?.scopeKey === scopeKey) {
        flushPendingScrollPersist();
      }
    };
  }, [flushPendingScrollPersist, scopeKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- detects React Activity hide/reveal cycles so scroll and passage anchors restore immediately on reveal
  useLayoutEffect(() => {
    return () => {
      hiddenByActivityRef.current = true;
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers a synchronous DOM scroll read for attention jumps before the debounced persistence runs
  useLayoutEffect(() => {
    if (!ready || attentionScope === undefined) return;
    return registerAttentionScroll(attentionScope, () => {
      const el = scrollerRef.current;
      if (el === null) {
        if (!hiddenByActivityRef.current) return null;
        const state = scrollStateRef.current;
        const savedAnchor = state.isFollowingBottom
          ? undefined
          : (heldAnchorRef.current ?? lastReadingAnchorRef.current);
        return {
          scrollTop: Math.max(0, Math.round(state.scrollTop)),
          followBottom: state.isFollowingBottom,
          ...(savedAnchor && { anchor: savedAnchor }),
        };
      }
      if (isScrollerHidden(el)) {
        const state = scrollStateRef.current;
        const savedAnchor = state.isFollowingBottom
          ? undefined
          : (heldAnchorRef.current ?? lastReadingAnchorRef.current);
        return {
          scrollTop: Math.max(0, Math.round(state.scrollTop)),
          followBottom: state.isFollowingBottom,
          ...(savedAnchor && { anchor: savedAnchor }),
        };
      }
      const scrollTop = Math.max(0, Math.round(el.scrollTop));
      const followBottom =
        scrollStateRef.current.isFollowingBottom &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= followEpsilonPx;
      const passage =
        followBottom || contentRef.current === null
          ? null
          : capturePassageAnchor(el, contentRef.current);
      return {
        scrollTop,
        followBottom,
        ...(passage && { anchor: passage }),
      };
    });
  }, [attentionScope, followEpsilonPx, ready]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores persisted scroll once per scope, re-applies anchors on Activity reveal, then follows bottom, holds a restored item anchor, or compensates rows inserted above the viewport
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || isScrollerHidden(el)) return;
    onMeasureRef.current?.(el);
    if (!ready) {
      lastTopSignatureRef.current = topSignature;
      lastContentSignatureRef.current = contentSignature;
      return;
    }

    const content = contentRef.current;
    const currentWidth = content ? measureContentWidth(el, content) : 0;
    const restore =
      scrollRestore?.key === scopeKey && appliedScrollRestore.current !== scrollRestore
        ? scrollRestore
        : undefined;
    if (restoredForScopeRef.current !== scopeKey || restore !== undefined) {
      restoredForScopeRef.current = scopeKey;
      hiddenByActivityRef.current = false;
      wasHiddenInResizeRef.current = false;
      lastReadingAnchorRef.current = null;
      lastContentSignatureRef.current = contentSignature;
      lastTopSignatureRef.current = topSignature;
      heldAnchorRef.current = null;
      if (currentWidth > 0) lastMeasuredWidthRef.current = currentWidth;
      if (restore !== undefined) {
        appliedScrollRestore.current = restore;
        pendingPersistRef.current = null;
        onPersistScrollRef.current?.(scopeKey, toPersistedScrollPosition(restore.position));
        onScrollRestored?.(restore);
      }
      const persisted = restore?.position ?? readPersistedScrollRef.current?.(scopeKey) ?? null;
      if (persisted && !persisted.followBottom) {
        heldAnchorRef.current = restoreAnchor ?? persisted.anchor ?? null;
        if (!reapplyHeldAnchor(el)) writeScrollTop(el, persisted.scrollTop);
        scrollStateRef.current = {
          scrollTop: el.scrollTop,
          isFollowingBottom: false,
          lastScrollHeight: el.scrollHeight,
        };
        syncJumpLatestState(el.scrollHeight - el.scrollTop - el.clientHeight > jumpThresholdPx);
        syncNewActivityState(false);
        return;
      }
      pinToBottom(el);
      syncJumpLatestState(false);
      syncNewActivityState(false);
      return;
    }

    if (hiddenByActivityRef.current) {
      hiddenByActivityRef.current = false;
      wasHiddenInResizeRef.current = false;
      const topChanged = lastTopSignatureRef.current !== topSignature;
      const contentChanged = lastContentSignatureRef.current !== contentSignature;
      lastTopSignatureRef.current = topSignature;
      lastContentSignatureRef.current = contentSignature;
      if (currentWidth > 0) lastMeasuredWidthRef.current = currentWidth;

      if (scrollStateRef.current.isFollowingBottom) {
        pinToBottom(el);
        syncJumpLatestState(false);
        syncNewActivityState(false);
        return;
      }
      const activeAnchor = heldAnchorRef.current ?? lastReadingAnchorRef.current;
      if (activeAnchor !== null) {
        heldAnchorRef.current = activeAnchor;
        if (!reapplyHeldAnchor(el, activeAnchor)) {
          writeScrollTop(el, scrollStateRef.current.scrollTop);
        }
      } else {
        writeScrollTop(el, scrollStateRef.current.scrollTop);
      }
      scrollStateRef.current.scrollTop = el.scrollTop;
      scrollStateRef.current.lastScrollHeight = el.scrollHeight;
      const shouldShowJumpLatest =
        el.scrollHeight - el.scrollTop - el.clientHeight > jumpThresholdPx;
      syncJumpLatestState(shouldShowJumpLatest);
      if (!shouldShowJumpLatest) {
        syncNewActivityState(false);
      } else if (contentChanged && !topChanged) {
        syncNewActivityState(true);
      }
      return;
    }

    const topChanged = lastTopSignatureRef.current !== topSignature;
    const contentChanged = lastContentSignatureRef.current !== contentSignature;
    if (!topChanged && !contentChanged) return;
    lastTopSignatureRef.current = topSignature;
    lastContentSignatureRef.current = contentSignature;
    if (currentWidth > 0) lastMeasuredWidthRef.current = currentWidth;

    const state = scrollStateRef.current;
    if (state.isFollowingBottom) {
      pinToBottom(el);
      return;
    }
    const pending = pendingPersistRef.current;
    const capturedAnchor =
      contentChanged && !topChanged
        ? (lastReadingAnchorRef.current ??
          (pending?.scopeKey === scopeKey ? (pending.position.anchor ?? null) : null))
        : null;
    if (!reapplyHeldAnchor(el, heldAnchorRef.current ?? capturedAnchor) && topChanged) {
      writeScrollTop(el, state.scrollTop + Math.max(0, el.scrollHeight - state.lastScrollHeight));
      state.scrollTop = el.scrollTop;
    }
    if (pending?.scopeKey === scopeKey && pending.position.scrollTop !== el.scrollTop) {
      pendingPersistRef.current = {
        scopeKey,
        position: { ...pending.position, scrollTop: el.scrollTop },
      };
    }
    if (contentChanged && !topChanged && showJumpLatestRef.current) {
      syncNewActivityState(true);
    }
    state.lastScrollHeight = el.scrollHeight;
    if (topChanged) continuePrefetch();
  }, [
    contentSignature,
    continuePrefetch,
    jumpThresholdPx,
    onScrollRestored,
    pinToBottom,
    ready,
    reapplyHeldAnchor,
    scopeKey,
    restoreAnchor,
    scrollRestore,
    syncJumpLatestState,
    syncNewActivityState,
    topSignature,
    writeScrollTop,
  ]);

  const releaseAnchor = useCallback(() => {
    heldAnchorRef.current = null;
    lastReadingAnchorRef.current = null;
    const cancel = cancelRestoreRef.current;
    if (!cancel) return;
    cancelRestoreRef.current = undefined;
    restoredForScopeRef.current = scopeKey;
    scrollStateRef.current.isFollowingBottom = false;
    cancel();
  }, [scopeKey]);

  const releaseFollow = useCallback(() => {
    releaseAnchor();
    scrollStateRef.current.isFollowingBottom = false;
  }, [releaseAnchor]);

  // React dispatches descendant shortcuts after native listeners on the scroller.
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || !SCROLL_KEYS.has(event.key)) return;
      const { currentTarget, target } = event;
      if (!(target instanceof Element) || !currentTarget.contains(target)) return;
      const upward =
        event.key === "PageUp" ||
        event.key === "ArrowUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey);
      if (nestedScrollerCanScroll(target, currentTarget, upward)) return;
      releaseAnchor();
      if (upward && currentTarget.scrollTop > 0) scrollStateRef.current.isFollowingBottom = false;
      if (upward) reportUpwardIntent(currentTarget);
    },
    [releaseAnchor, reportUpwardIntent],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-pins bottom (or a restored/reading anchor across reflows) on ResizeObserver changes and drops follow on upward wheel/touch intent before the next resize can snap back
  useEffect(() => {
    const contentEl = contentRef.current;
    const scrollEl = scrollerRef.current;
    let touchStartY: number | null = null;
    const handleInspect = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('button[aria-expanded="false"]'))
        releaseFollow();
    };
    const handleWheel = (event: WheelEvent) => {
      if (!scrollEl || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
      }
      const upward = event.deltaY < 0;
      if (nestedScrollerCanScroll(event.target, scrollEl, upward)) return;
      releaseAnchor();
      if (upward && scrollEl.scrollTop > 0) scrollStateRef.current.isFollowingBottom = false;
      if (upward) reportUpwardIntent(scrollEl);
    };
    const handleTouchStart = (event: TouchEvent) => {
      releaseAnchor();
      touchStartY = event.touches?.[0]?.clientY ?? null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const currentY = event.touches?.[0]?.clientY;
      if (
        scrollEl &&
        touchStartY !== null &&
        currentY !== undefined &&
        currentY > touchStartY &&
        scrollEl.scrollTop > 0 &&
        !nestedScrollerCanScroll(event.target, scrollEl, true)
      ) {
        scrollStateRef.current.isFollowingBottom = false;
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target === scrollEl || cancelRestoreRef.current !== undefined) {
        releaseAnchor();
      }
    };
    scrollEl?.addEventListener("click", handleInspect, true);
    scrollEl?.addEventListener("wheel", handleWheel, { passive: true });
    scrollEl?.addEventListener("touchstart", handleTouchStart, { passive: true });
    scrollEl?.addEventListener("touchmove", handleTouchMove, { passive: true });
    scrollEl?.addEventListener("pointerdown", handlePointerDown);

    const reconcileResize = () => {
      const currentScroller = scrollerRef.current;
      const currentContent = contentRef.current;
      if (!currentScroller || !currentContent || !ready) return;
      const collapsedToZero =
        wasVisibleInResizeRef.current &&
        currentScroller.clientHeight === 0 &&
        currentScroller.clientWidth === 0 &&
        currentScroller.scrollHeight === 0;
      if (isScrollerHidden(currentScroller) || collapsedToZero) {
        wasHiddenInResizeRef.current = true;
        return;
      }
      if (currentScroller.clientHeight > 0 || currentScroller.clientWidth > 0) {
        wasVisibleInResizeRef.current = true;
      }
      onMeasureRef.current?.(currentScroller);

      const prevWidth = lastMeasuredWidthRef.current;
      const nextWidth = measureContentWidth(currentScroller, currentContent);
      const widthChanged = prevWidth > 0 && nextWidth > 0 && Math.abs(nextWidth - prevWidth) >= 1;
      if (nextWidth > 0) lastMeasuredWidthRef.current = nextWidth;

      const revealedFromCssHide = wasHiddenInResizeRef.current;
      wasHiddenInResizeRef.current = false;

      if (scrollStateRef.current.isFollowingBottom) {
        pinToBottom(currentScroller);
        return;
      }

      const heightChanged =
        currentScroller.scrollHeight !== scrollStateRef.current.lastScrollHeight;
      const activeAnchor =
        heldAnchorRef.current ??
        (widthChanged || heightChanged || revealedFromCssHide
          ? lastReadingAnchorRef.current
          : null);
      if (activeAnchor !== null) {
        reapplyHeldAnchor(currentScroller, activeAnchor);
        const pending = pendingPersistRef.current;
        if (
          pending?.scopeKey === scopeKey &&
          pending.position.scrollTop !== currentScroller.scrollTop
        ) {
          pendingPersistRef.current = {
            scopeKey,
            position: { ...pending.position, scrollTop: currentScroller.scrollTop },
          };
        }
      } else if (revealedFromCssHide && scrollStateRef.current.scrollTop > 0) {
        writeScrollTop(currentScroller, scrollStateRef.current.scrollTop);
      }
      scrollStateRef.current.scrollTop = currentScroller.scrollTop;
      scrollStateRef.current.lastScrollHeight = currentScroller.scrollHeight;
      const shouldShowJumpLatest =
        currentScroller.scrollHeight - currentScroller.scrollTop - currentScroller.clientHeight >
        jumpThresholdPx;
      syncJumpLatestState(shouldShowJumpLatest);
      if (!shouldShowJumpLatest) syncNewActivityState(false);
    };

    let resizeFrame: number | null = null;
    const observer =
      contentEl && typeof globalThis.ResizeObserver !== "undefined"
        ? new globalThis.ResizeObserver((entries) => {
            // At fractional zoom WebKit can resize a Markdown block again during delivery.
            // Coalesce content-only changes, but restore the viewport immediately on resize.
            if (
              !Number.isInteger(globalThis.devicePixelRatio ?? 1) &&
              entries.every((entry) => entry.target === contentEl) &&
              typeof requestAnimationFrame === "function"
            ) {
              resizeFrame ??= requestAnimationFrame(() => {
                resizeFrame = null;
                reconcileResize();
              });
              return;
            }
            if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
            resizeFrame = null;
            reconcileResize();
          })
        : null;
    if (observer && contentEl) {
      observer.observe(contentEl);
      if (scrollEl) observer.observe(scrollEl);
    }
    return () => {
      observer?.disconnect();
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      scrollEl?.removeEventListener("click", handleInspect, true);
      scrollEl?.removeEventListener("wheel", handleWheel);
      scrollEl?.removeEventListener("touchstart", handleTouchStart);
      scrollEl?.removeEventListener("touchmove", handleTouchMove);
      scrollEl?.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [
    jumpThresholdPx,
    pinToBottom,
    ready,
    reapplyHeldAnchor,
    releaseAnchor,
    releaseFollow,
    reportUpwardIntent,
    scopeKey,
    syncJumpLatestState,
    syncNewActivityState,
    writeScrollTop,
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || isScrollerHidden(el)) return;
    const state = scrollStateRef.current;
    const roundedScrollTop = Math.max(0, Math.round(el.scrollTop));
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const programmaticScrollTop = lastProgrammaticScrollTopRef.current;
    lastProgrammaticScrollTopRef.current = null;
    if (programmaticScrollTop !== null && Math.abs(roundedScrollTop - programmaticScrollTop) <= 1) {
      state.scrollTop = roundedScrollTop;
      state.lastScrollHeight = el.scrollHeight;
      return;
    }
    releaseAnchor();
    const movedUp = roundedScrollTop < state.scrollTop && el.scrollHeight >= state.lastScrollHeight;
    const nextFollowing =
      distanceFromBottom < 1 || (distanceFromBottom <= followEpsilonPx && !movedUp);
    const nearTop =
      roundedScrollTop < state.scrollTop &&
      (roundedScrollTop <= REACHED_TOP_THRESHOLD_PX ||
        (movedUp && roundedScrollTop <= prefetchDistance(el)));
    const shouldShowJumpLatest = distanceFromBottom > jumpThresholdPx;
    if (roundedScrollTop > state.scrollTop) prefetchesRef.current = 0;

    state.scrollTop = roundedScrollTop;
    state.isFollowingBottom = nextFollowing;
    state.lastScrollHeight = el.scrollHeight;
    syncJumpLatestState(shouldShowJumpLatest);
    if (!shouldShowJumpLatest) syncNewActivityState(false);

    const content = contentRef.current;
    const passage = nextFollowing || content === null ? null : capturePassageAnchor(el, content);
    lastReadingAnchorRef.current = passage;
    if (!nextFollowing && content !== null) {
      const width = measureContentWidth(el, content);
      if (width > 0) lastMeasuredWidthRef.current = width;
    }
    if (onPersistScrollRef.current) {
      schedulePersist(
        passage
          ? {
              scrollTop: roundedScrollTop,
              followBottom: nextFollowing,
              anchor: toScrollAnchor(passage),
            }
          : { scrollTop: roundedScrollTop, followBottom: nextFollowing },
      );
    }
    if (nearTop && !nextFollowing) reportNearTop(el);
  }, [
    followEpsilonPx,
    jumpThresholdPx,
    releaseAnchor,
    reportNearTop,
    schedulePersist,
    syncJumpLatestState,
    syncNewActivityState,
  ]);

  const jumpToLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    releaseAnchor();
    pinToBottom(el);
    syncJumpLatestState(false);
    syncNewActivityState(false);

    if (onPersistScrollRef.current) {
      pendingPersistRef.current = {
        scopeKey,
        position: { scrollTop: Math.max(0, Math.round(el.scrollTop)), followBottom: true },
      };
      flushPendingScrollPersist();
    }
  }, [
    flushPendingScrollPersist,
    pinToBottom,
    releaseAnchor,
    scopeKey,
    syncJumpLatestState,
    syncNewActivityState,
  ]);

  const capturePassage = useCallback((): PassageAnchor | null => {
    const el = scrollerRef.current;
    const content = contentRef.current;
    if (el === null || content === null || isScrollerHidden(el)) {
      return hiddenByActivityRef.current && !scrollStateRef.current.isFollowingBottom
        ? (heldAnchorRef.current ?? lastReadingAnchorRef.current)
        : null;
    }
    return capturePassageAnchor(el, content);
  }, []);

  const restorePassage = useCallback(
    (anchor: PassageAnchor): boolean => {
      const el = scrollerRef.current;
      const content = contentRef.current;
      if (el === null || content === null || anchor.itemKey.length === 0) return false;
      const anchorEl = resolveAnchorElement(content, anchor.itemKey);
      if (anchorEl === null) return false;

      if (isScrollerHidden(el)) {
        heldAnchorRef.current = anchor;
        lastReadingAnchorRef.current = anchor;
        scrollStateRef.current.isFollowingBottom = false;
        hiddenByActivityRef.current = true;
        return true;
      }

      let resolution = resolvePassageScrollDelta(el, content, anchorEl, anchor);
      if (!resolution.resolved && resolution.foldedCodeBlock !== null) {
        const toggle = resolution.foldedCodeBlock.querySelector<HTMLButtonElement>(
          'button[data-code-fold-toggle="true"]',
        );
        if (toggle !== null) {
          flushSync(() => {
            toggle.click();
          });
          const refreshedAnchorEl = findAnchorElement(content, anchor.itemKey);
          if (refreshedAnchorEl === null) return false;
          lastAnchorElRef.current = { itemKey: anchor.itemKey, element: refreshedAnchorEl };
          resolution = resolvePassageScrollDelta(el, content, refreshedAnchorEl, anchor);
        }
      }
      if (!resolution.resolved) return false;

      heldAnchorRef.current = anchor;
      lastReadingAnchorRef.current = anchor;
      if (Math.abs(resolution.delta) >= 1) writeScrollTop(el, el.scrollTop + resolution.delta);
      const width = measureContentWidth(el, content);
      if (width > 0) lastMeasuredWidthRef.current = width;
      scrollStateRef.current = {
        scrollTop: el.scrollTop,
        isFollowingBottom: false,
        lastScrollHeight: el.scrollHeight,
      };

      const shouldShowJumpLatest =
        el.scrollHeight - el.scrollTop - el.clientHeight > jumpThresholdPx;
      syncJumpLatestState(shouldShowJumpLatest);
      if (!shouldShowJumpLatest) syncNewActivityState(false);

      schedulePersist({
        scrollTop: Math.max(0, Math.round(el.scrollTop)),
        followBottom: false,
        anchor: toScrollAnchor(anchor),
      });
      return true;
    },
    [
      jumpThresholdPx,
      resolveAnchorElement,
      schedulePersist,
      syncJumpLatestState,
      syncNewActivityState,
      writeScrollTop,
    ],
  );

  const captureScrollBaseline = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    scrollStateRef.current.scrollTop = el.scrollTop;
    scrollStateRef.current.lastScrollHeight = el.scrollHeight;
  }, []);

  return {
    scrollerRef,
    contentRef,
    showJumpLatest,
    hasNewActivity,
    handleScroll,
    handleKeyDown,
    jumpToLatest,
    capturePassage,
    restorePassage,
    flushPendingScrollPersist,
    captureScrollBaseline,
    releaseFollow,
  };
}

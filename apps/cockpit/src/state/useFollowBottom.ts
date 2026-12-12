import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { registerAttentionScroll } from "./attentionScroll.ts";
import type { AttentionScrollRestore } from "./cockpitStore.ts";

export interface ScrollAnchor {
  readonly itemKey: string;
  readonly offsetPx: number;
}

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
  readonly onReachTop?: () => void;
}

export interface UseFollowBottomResult {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly showJumpLatest: boolean;
  readonly hasNewActivity: boolean;
  readonly handleScroll: () => void;
  readonly handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly jumpToLatest: () => void;
  readonly flushPendingScrollPersist: () => void;
  readonly captureScrollBaseline: () => void;
  readonly releaseFollow: () => void;
}

const SCROLL_ANCHOR_ATTRIBUTE = "data-scroll-anchor";

const DEFAULT_FOLLOW_EPSILON_PX = 4;
const DEFAULT_JUMP_THRESHOLD_PX = 160;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
const REACHED_TOP_THRESHOLD_PX = 4;
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

function escapeAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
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

// Anchors are direct children of the content element, so a binary search over rects stays O(log n) per scroll.
function captureScrollAnchor(
  scroller: HTMLElement,
  content: HTMLElement,
): ScrollAnchor | undefined {
  const children = content.children;
  const viewportTop = scroller.getBoundingClientRect().top;
  let low = 0;
  let high = children.length - 1;
  let firstVisible = children.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (children[mid]!.getBoundingClientRect().bottom > viewportTop) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  for (let index = firstVisible; index < children.length; index += 1) {
    const child = children[index]!;
    const itemKey = child.getAttribute(SCROLL_ANCHOR_ATTRIBUTE);
    if (itemKey) {
      return { itemKey, offsetPx: Math.round(child.getBoundingClientRect().top - viewportTop) };
    }
  }
  return undefined;
}

function findAnchorElement(content: HTMLElement, itemKey: string): Element | null {
  return content.querySelector(`[${SCROLL_ANCHOR_ATTRIBUTE}="${escapeAttributeValue(itemKey)}"]`);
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
    onReachTop,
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
  const heldAnchorRef = useRef<ScrollAnchor | null>(null);
  const lastScrollAnchorRef = useRef<ScrollAnchor | null>(null);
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
  const onReachTopRef = useRef(onReachTop);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest optional callbacks available to ResizeObserver, pagehide, and layout handlers without re-subscribing
  useLayoutEffect(() => {
    readPersistedScrollRef.current = readPersistedScroll;
    onPersistScrollRef.current = onPersistScroll;
    cancelRestoreRef.current = onCancelRestore;
    onMeasureRef.current = onMeasure;
    onReachTopRef.current = onReachTop;
  }, [onCancelRestore, onMeasure, onPersistScroll, onReachTop, readPersistedScroll]);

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

  // Remembers our own scrollTop writes so their async scroll events are not mistaken for user intent.
  const writeScrollTop = useCallback((el: HTMLDivElement, top: number) => {
    const before = Math.round(el.scrollTop);
    el.scrollTop = top;
    const after = Math.round(el.scrollTop);
    if (after !== before) lastProgrammaticScrollTopRef.current = after;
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

  const reapplyHeldAnchor = useCallback(
    (el: HTMLDivElement, anchor = heldAnchorRef.current) => {
      const content = contentRef.current;
      if (anchor === null || content === null) return false;
      const anchorEl = findAnchorElement(content, anchor.itemKey);
      if (anchorEl === null) {
        if (anchor === heldAnchorRef.current) heldAnchorRef.current = null;
        return false;
      }
      const delta =
        anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offsetPx;
      if (Math.abs(delta) >= 1) writeScrollTop(el, el.scrollTop + delta);
      scrollStateRef.current.scrollTop = el.scrollTop;
      return true;
    },
    [writeScrollTop],
  );

  const flushPendingScrollPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const pending = pendingPersistRef.current;
    if (pending !== null) {
      pendingPersistRef.current = null;
      onPersistScrollRef.current?.(pending.scopeKey, pending.position);
    }
  }, []);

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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers a synchronous DOM scroll read for attention jumps before the debounced persistence runs
  useLayoutEffect(() => {
    if (!ready || attentionScope === undefined) return;
    return registerAttentionScroll(attentionScope, () => {
      const el = scrollerRef.current;
      if (el === null) return null;
      const scrollTop = Math.max(0, Math.round(el.scrollTop));
      const followBottom =
        scrollStateRef.current.isFollowingBottom &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= followEpsilonPx;
      const anchor =
        followBottom || contentRef.current === null
          ? undefined
          : captureScrollAnchor(el, contentRef.current);
      return { scrollTop, followBottom, ...(anchor && { anchor }) };
    });
  }, [attentionScope, followEpsilonPx, ready]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores persisted scroll once per scope, then follows bottom, holds a restored item anchor, or compensates rows inserted above the viewport
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    onMeasureRef.current?.(el);
    if (!ready) {
      lastTopSignatureRef.current = topSignature;
      lastContentSignatureRef.current = contentSignature;
      return;
    }

    const restore =
      scrollRestore?.key === scopeKey && appliedScrollRestore.current !== scrollRestore
        ? scrollRestore
        : undefined;
    if (restoredForScopeRef.current !== scopeKey || restore !== undefined) {
      restoredForScopeRef.current = scopeKey;
      lastScrollAnchorRef.current = null;
      lastContentSignatureRef.current = contentSignature;
      lastTopSignatureRef.current = topSignature;
      heldAnchorRef.current = null;
      if (restore !== undefined) {
        appliedScrollRestore.current = restore;
        pendingPersistRef.current = null;
        onPersistScrollRef.current?.(scopeKey, restore.position);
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

    const topChanged = lastTopSignatureRef.current !== topSignature;
    const contentChanged = lastContentSignatureRef.current !== contentSignature;
    if (!topChanged && !contentChanged) return;
    lastTopSignatureRef.current = topSignature;
    lastContentSignatureRef.current = contentSignature;

    const state = scrollStateRef.current;
    if (state.isFollowingBottom) {
      pinToBottom(el);
      return;
    }
    const pending = pendingPersistRef.current;
    const capturedAnchor =
      contentChanged && !topChanged
        ? ((pending?.scopeKey === scopeKey ? pending.position.anchor : undefined) ??
          lastScrollAnchorRef.current)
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
  }, [
    contentSignature,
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
    const cancel = cancelRestoreRef.current;
    if (!cancel) return;
    cancelRestoreRef.current = undefined;
    restoredForScopeRef.current = scopeKey;
    scrollStateRef.current.isFollowingBottom = false;
    lastScrollAnchorRef.current = null;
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
    },
    [releaseAnchor],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-pins bottom (or a restored anchor) on ResizeObserver changes and drops follow on upward wheel/touch intent before the next resize can snap back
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
    };
    const handleTouchStart = (event: TouchEvent) => {
      releaseAnchor();
      touchStartY = event.touches[0]?.clientY ?? null;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const currentY = event.touches[0]?.clientY;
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
    scrollEl?.addEventListener("click", handleInspect, true);
    scrollEl?.addEventListener("wheel", handleWheel, { passive: true });
    scrollEl?.addEventListener("touchstart", handleTouchStart, { passive: true });
    scrollEl?.addEventListener("touchmove", handleTouchMove, { passive: true });
    scrollEl?.addEventListener("pointerdown", releaseAnchor);

    const observer =
      contentEl && typeof globalThis.ResizeObserver !== "undefined"
        ? new globalThis.ResizeObserver(() => {
            const currentScroller = scrollerRef.current;
            if (!currentScroller || !ready) return;
            onMeasureRef.current?.(currentScroller);
            if (scrollStateRef.current.isFollowingBottom) {
              pinToBottom(currentScroller);
              return;
            }
            reapplyHeldAnchor(currentScroller);
            scrollStateRef.current.lastScrollHeight = currentScroller.scrollHeight;
            const shouldShowJumpLatest =
              currentScroller.scrollHeight -
                currentScroller.scrollTop -
                currentScroller.clientHeight >
              jumpThresholdPx;
            syncJumpLatestState(shouldShowJumpLatest);
            if (!shouldShowJumpLatest) syncNewActivityState(false);
          })
        : null;
    if (observer && contentEl) {
      observer.observe(contentEl);
      if (scrollEl) observer.observe(scrollEl);
    }
    return () => {
      observer?.disconnect();
      scrollEl?.removeEventListener("click", handleInspect, true);
      scrollEl?.removeEventListener("wheel", handleWheel);
      scrollEl?.removeEventListener("touchstart", handleTouchStart);
      scrollEl?.removeEventListener("touchmove", handleTouchMove);
      scrollEl?.removeEventListener("pointerdown", releaseAnchor);
    };
  }, [
    jumpThresholdPx,
    pinToBottom,
    ready,
    reapplyHeldAnchor,
    releaseAnchor,
    releaseFollow,
    syncJumpLatestState,
    syncNewActivityState,
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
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
    const reachedTop =
      roundedScrollTop <= REACHED_TOP_THRESHOLD_PX && roundedScrollTop < state.scrollTop;
    const shouldShowJumpLatest = distanceFromBottom > jumpThresholdPx;

    state.scrollTop = roundedScrollTop;
    state.isFollowingBottom = nextFollowing;
    state.lastScrollHeight = el.scrollHeight;
    syncJumpLatestState(shouldShowJumpLatest);
    if (!shouldShowJumpLatest) syncNewActivityState(false);

    const anchor =
      nextFollowing || contentRef.current === null
        ? undefined
        : captureScrollAnchor(el, contentRef.current);
    lastScrollAnchorRef.current = anchor ?? null;
    if (onPersistScrollRef.current) {
      pendingPersistRef.current = {
        scopeKey,
        position: anchor
          ? { scrollTop: roundedScrollTop, followBottom: nextFollowing, anchor }
          : { scrollTop: roundedScrollTop, followBottom: nextFollowing },
      };
      if (persistTimerRef.current !== null) {
        clearTimeout(persistTimerRef.current);
      }
      persistTimerRef.current = setTimeout(() => {
        flushPendingScrollPersist();
      }, persistDebounceMs);
    }
    if (reachedTop && !nextFollowing) onReachTopRef.current?.();
  }, [
    flushPendingScrollPersist,
    followEpsilonPx,
    jumpThresholdPx,
    persistDebounceMs,
    releaseAnchor,
    scopeKey,
    syncJumpLatestState,
    syncNewActivityState,
  ]);

  const jumpToLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    releaseAnchor();
    lastScrollAnchorRef.current = null;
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
    flushPendingScrollPersist,
    captureScrollBaseline,
    releaseFollow,
  };
}

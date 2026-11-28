import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface PersistedScrollPosition {
  readonly scrollTop: number;
  readonly followBottom: boolean;
}

export interface UseFollowBottomOptions {
  readonly scopeKey?: string;
  readonly contentSignature?: string;
  readonly ready?: boolean;
  readonly followEpsilonPx?: number;
  readonly jumpThresholdPx?: number;
  readonly persistDebounceMs?: number;
  readonly readPersistedScroll?: (scopeKey: string) => PersistedScrollPosition | null;
  readonly onPersistScroll?: (scopeKey: string, position: PersistedScrollPosition) => void;
  readonly onMeasure?: (scroller: HTMLDivElement) => void;
}

export interface UseFollowBottomResult {
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly isFollowingBottom: boolean;
  readonly showJumpLatest: boolean;
  readonly handleScroll: () => void;
  readonly jumpToLatest: () => void;
  readonly flushPendingScrollPersist: () => void;
  readonly preserveAnchorAcrossPrepend: (loadOlder: () => Promise<void>) => Promise<void>;
}

const DEFAULT_FOLLOW_EPSILON_PX = 4;
const DEFAULT_JUMP_THRESHOLD_PX = 160;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;

export function useFollowBottom(options: UseFollowBottomOptions = {}): UseFollowBottomResult {
  const {
    scopeKey = "default",
    contentSignature = "",
    ready = true,
    followEpsilonPx = DEFAULT_FOLLOW_EPSILON_PX,
    jumpThresholdPx = DEFAULT_JUMP_THRESHOLD_PX,
    persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS,
    readPersistedScroll,
    onPersistScroll,
    onMeasure,
  } = options;

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrollStateRef = useRef({
    scrollTop: 0,
    isFollowingBottom: true,
    lastScrollHeight: 0,
  });
  const restoredForScopeRef = useRef<string | null>(null);
  const lastContentSignatureRef = useRef<string>("");
  const showJumpLatestRef = useRef(false);
  const isFollowingBottomRef = useRef(true);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPersistRef = useRef<{
    readonly scopeKey: string;
    readonly scrollTop: number;
    readonly followBottom: boolean;
  } | null>(null);

  const readPersistedScrollRef = useRef(readPersistedScroll);
  const onPersistScrollRef = useRef(onPersistScroll);
  const onMeasureRef = useRef(onMeasure);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest optional callbacks available to ResizeObserver, pagehide, and layout handlers without re-subscribing
  useLayoutEffect(() => {
    readPersistedScrollRef.current = readPersistedScroll;
    onPersistScrollRef.current = onPersistScroll;
    onMeasureRef.current = onMeasure;
  }, [onMeasure, onPersistScroll, readPersistedScroll]);

  const [isFollowingBottom, setIsFollowingBottom] = useState(true);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const syncFollowingState = useCallback((nextFollowing: boolean) => {
    scrollStateRef.current.isFollowingBottom = nextFollowing;
    if (isFollowingBottomRef.current !== nextFollowing) {
      isFollowingBottomRef.current = nextFollowing;
      setIsFollowingBottom(nextFollowing);
    }
  }, []);

  const syncJumpLatestState = useCallback((shouldShow: boolean) => {
    if (showJumpLatestRef.current !== shouldShow) {
      showJumpLatestRef.current = shouldShow;
      setShowJumpLatest(shouldShow);
    }
  }, []);

  const flushPendingScrollPersist = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    const pending = pendingPersistRef.current;
    if (pending !== null) {
      pendingPersistRef.current = null;
      onPersistScrollRef.current?.(pending.scopeKey, {
        scrollTop: pending.scrollTop,
        followBottom: pending.followBottom,
      });
    }
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes debounced scroll position on window pagehide, scope switch, and unmount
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores initial persisted scroll once per scope and pins to bottom when content updates while following
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    onMeasureRef.current?.(el);
    if (!ready) return;

    if (restoredForScopeRef.current !== scopeKey) {
      restoredForScopeRef.current = scopeKey;
      lastContentSignatureRef.current = contentSignature;
      const initialPersisted = readPersistedScrollRef.current?.(scopeKey) ?? null;
      if (initialPersisted && !initialPersisted.followBottom) {
        el.scrollTop = initialPersisted.scrollTop;
        scrollStateRef.current = {
          scrollTop: initialPersisted.scrollTop,
          isFollowingBottom: false,
          lastScrollHeight: el.scrollHeight,
        };
        syncFollowingState(false);
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        syncJumpLatestState(distanceFromBottom > jumpThresholdPx);
        return;
      }
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = bottomTop;
      scrollStateRef.current = {
        scrollTop: bottomTop,
        isFollowingBottom: true,
        lastScrollHeight: el.scrollHeight,
      };
      syncFollowingState(true);
      syncJumpLatestState(false);
      return;
    }

    if (lastContentSignatureRef.current === contentSignature) return;
    lastContentSignatureRef.current = contentSignature;

    if (scrollStateRef.current.isFollowingBottom) {
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = bottomTop;
      scrollStateRef.current.scrollTop = bottomTop;
    }
    scrollStateRef.current.lastScrollHeight = el.scrollHeight;
  }, [contentSignature, jumpThresholdPx, ready, scopeKey, syncFollowingState, syncJumpLatestState]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-pins scroll bottom on ResizeObserver changes without triggering React re-renders
  useEffect(() => {
    const contentEl = contentRef.current;
    const scrollEl = scrollerRef.current;
    if (!contentEl || typeof globalThis.ResizeObserver === "undefined") return;

    const observer = new globalThis.ResizeObserver(() => {
      const currentScroller = scrollerRef.current;
      if (!currentScroller) return;
      onMeasureRef.current?.(currentScroller);
      scrollStateRef.current.lastScrollHeight = currentScroller.scrollHeight;
      if (!scrollStateRef.current.isFollowingBottom) return;
      const bottomTop = Math.max(0, currentScroller.scrollHeight - currentScroller.clientHeight);
      currentScroller.scrollTop = bottomTop;
      scrollStateRef.current.scrollTop = bottomTop;
    });
    observer.observe(contentEl);
    if (scrollEl) {
      observer.observe(scrollEl);
    }
    return () => {
      observer.disconnect();
    };
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nextFollowing = distanceFromBottom <= followEpsilonPx;
    const shouldShowJumpLatest = distanceFromBottom > jumpThresholdPx;
    const roundedScrollTop = Math.max(0, Math.round(el.scrollTop));

    scrollStateRef.current.scrollTop = roundedScrollTop;
    scrollStateRef.current.lastScrollHeight = el.scrollHeight;
    syncFollowingState(nextFollowing);
    syncJumpLatestState(shouldShowJumpLatest);

    if (onPersistScrollRef.current) {
      pendingPersistRef.current = {
        scopeKey,
        scrollTop: roundedScrollTop,
        followBottom: nextFollowing,
      };
      if (persistTimerRef.current !== null) {
        clearTimeout(persistTimerRef.current);
      }
      persistTimerRef.current = setTimeout(() => {
        flushPendingScrollPersist();
      }, persistDebounceMs);
    }
  }, [
    flushPendingScrollPersist,
    followEpsilonPx,
    jumpThresholdPx,
    persistDebounceMs,
    scopeKey,
    syncFollowingState,
    syncJumpLatestState,
  ]);

  const jumpToLatest = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = bottomTop;
    scrollStateRef.current = {
      scrollTop: bottomTop,
      isFollowingBottom: true,
      lastScrollHeight: el.scrollHeight,
    };
    syncFollowingState(true);
    syncJumpLatestState(false);

    if (onPersistScrollRef.current) {
      pendingPersistRef.current = {
        scopeKey,
        scrollTop: Math.max(0, Math.round(bottomTop)),
        followBottom: true,
      };
      flushPendingScrollPersist();
    }
  }, [flushPendingScrollPersist, scopeKey, syncFollowingState, syncJumpLatestState]);

  const preserveAnchorAcrossPrepend = useCallback(async (loadOlder: () => Promise<void>) => {
    const el = scrollerRef.current;
    const previousHeight = el?.scrollHeight ?? 0;
    const previousTop = el?.scrollTop ?? 0;
    await loadOlder();
    if (el) {
      const nextHeight = el.scrollHeight;
      el.scrollTop = previousTop + Math.max(0, nextHeight - previousHeight);
      scrollStateRef.current.scrollTop = el.scrollTop;
      scrollStateRef.current.lastScrollHeight = nextHeight;
    }
  }, []);

  return {
    scrollerRef,
    contentRef,
    isFollowingBottom,
    showJumpLatest,
    handleScroll,
    jumpToLatest,
    flushPendingScrollPersist,
    preserveAnchorAcrossPrepend,
  };
}

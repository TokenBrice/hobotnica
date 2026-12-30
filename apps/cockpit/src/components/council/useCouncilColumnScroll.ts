import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";

import { getCachedWordsMarkdown } from "../../markdown/wordsBridge.ts";
import {
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  type MarkdownHeadingAnchor,
} from "../../state/councilCompareHelpers.ts";
import {
  getCouncilCacheGeneration,
  patchCouncilScopeMemory,
  readCouncilScopeMemory,
  type CouncilViewMode,
} from "../../state/councilSessionCache.ts";
import {
  hasReadableEvidence,
  lacksWholeReport,
  type HydrationOutcome,
  type ResolvedCouncilSeat,
} from "./useCouncilReportHydration.ts";

const COLUMN_SCROLL_SAVE_DELAY_MS = 160;

export interface QueuedColumnJump {
  readonly id: number;
  readonly scopeKey: string | null;
  readonly seatId: string;
  readonly kind: "blocker" | "heading";
  readonly targetKey: string;
  readonly targetHeadingId?: string | undefined;
}

type JumpResolution =
  | { readonly status: "found"; readonly element: HTMLElement }
  | { readonly status: "wait" }
  | { readonly status: "fallback-top" };

export function findHeadingElementInContainer(
  containerEl: HTMLElement,
  targetKey: string,
  targetHeadingId?: string,
): HTMLElement | null {
  const headingNodes = Array.from(containerEl.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
  if (headingNodes.length === 0) return null;

  const syntheticAnchors: Array<{
    readonly node: HTMLElement;
    readonly anchor: MarkdownHeadingAnchor;
  }> = [];
  const usedIds = new Map<string, number>();

  for (let index = 0; index < headingNodes.length; index += 1) {
    const node = headingNodes[index]!;
    const rawText = (node.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (rawText.length === 0) continue;
    const parsed = extractMarkdownHeadings(`# ${rawText}`)[0];
    if (parsed !== undefined) {
      const count = (usedIds.get(parsed.id) ?? 0) + 1;
      usedIds.set(parsed.id, count);
      const occurrenceId = count === 1 ? parsed.id : `${parsed.id}-${count}`;
      syntheticAnchors.push({ node, anchor: { ...parsed, id: occurrenceId } });
    }
  }

  if (targetHeadingId !== undefined) {
    const exactById = syntheticAnchors.find((entry) => entry.anchor.id === targetHeadingId);
    if (exactById !== undefined) {
      return exactById.node;
    }
  }

  const matchedKey = findMatchingHeadingKey(
    syntheticAnchors.map((entry) => entry.anchor),
    targetKey,
  );
  if (matchedKey === null) return null;
  const matched = syntheticAnchors.find((entry) => entry.anchor.normalizedKey === matchedKey);
  return matched?.node ?? null;
}

export function scrollElementIntoContainer(containerEl: HTMLElement, targetEl: HTMLElement): void {
  const containerRect = containerEl.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  const hasRectGeometry =
    containerRect.height > 0 || targetRect.top !== 0 || containerRect.top !== 0;

  let nextTop: number;
  if (hasRectGeometry) {
    nextTop = containerEl.scrollTop + (targetRect.top - containerRect.top);
  } else {
    let offset = 0;
    let cursor: HTMLElement | null = targetEl;
    while (cursor !== null && cursor !== containerEl) {
      offset += cursor.offsetTop;
      cursor = cursor.offsetParent instanceof HTMLElement ? cursor.offsetParent : null;
    }
    nextTop = offset;
  }

  containerEl.scrollTop = Math.max(0, nextTop);
}

function observeElementUntil(el: HTMLElement, check: () => boolean): MutationObserver | null {
  if (typeof globalThis.MutationObserver === "undefined") return null;
  const observer = new globalThis.MutationObserver(() => {
    if (check()) observer.disconnect();
  });
  observer.observe(el, { childList: true, subtree: true });
  return observer;
}

function hasExpectedMarkdownHeading(
  headings: ReadonlyArray<MarkdownHeadingAnchor>,
  targetKey: string,
  targetHeadingId?: string,
): boolean {
  if (targetHeadingId !== undefined && headings.some((heading) => heading.id === targetHeadingId)) {
    return true;
  }
  return findMatchingHeadingKey(headings, targetKey) !== null;
}

function resolveJumpTarget(
  containerEl: HTMLElement,
  seat: ResolvedCouncilSeat,
  jump: QueuedColumnJump,
  hydrationPending: boolean,
): JumpResolution {
  if (jump.kind === "blocker") {
    const structuredBlocker = containerEl.querySelector<HTMLElement>(
      '[data-finding-priority="blocker"]',
    );
    if (structuredBlocker !== null) {
      return { status: "found", element: structuredBlocker };
    }
    const awaitingStructuredFindings =
      hydrationPending &&
      seat.review?.findings == null &&
      (seat.entry.structuredVerdict !== undefined || lacksWholeReport(seat.entry));
    if (awaitingStructuredFindings) {
      return { status: "wait" };
    }
  }

  const headingEl = findHeadingElementInContainer(
    containerEl,
    jump.targetKey,
    jump.targetHeadingId,
  );
  if (headingEl !== null) {
    return { status: "found", element: headingEl };
  }

  if (hasExpectedMarkdownHeading(seat.headings, jump.targetKey, jump.targetHeadingId)) {
    return { status: "wait" };
  }

  if (hydrationPending && lacksWholeReport(seat.entry)) {
    return { status: "wait" };
  }

  if (jump.kind === "blocker") {
    const structuredFindings =
      containerEl.querySelector<HTMLElement>('[data-review-findings="true"]') ??
      containerEl.querySelector<HTMLElement>('[data-review-details="true"]');
    if (structuredFindings !== null) {
      return { status: "found", element: structuredFindings };
    }
  }

  return { status: "fallback-top" };
}

export interface UseCouncilColumnScrollOptions {
  readonly scopeKey: string | null;
  readonly viewMode: CouncilViewMode;
  readonly openSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly hydrationOutcomes: Readonly<Record<string, HydrationOutcome>>;
  readonly isSeatHydrationPending: (seat: ResolvedCouncilSeat) => boolean;
  readonly hasRetainedOpenColumns: boolean;
  readonly freezeOpenColumnsPatch: () => { readonly openColumnSeatIds?: ReadonlyArray<string> };
  readonly retryHydrationJumpRef: RefObject<((seatId: string) => void) | null>;
}

export interface UseCouncilColumnScrollResult {
  readonly registerColumnScrollNode: (seatKey: string, node: HTMLDivElement | null) => void;
  readonly handleColumnScroll: (seat: ResolvedCouncilSeat, scrollEl: HTMLDivElement) => void;
  readonly queueColumnJump: (jump: Omit<QueuedColumnJump, "id" | "scopeKey">) => void;
  readonly cancelQueuedJump: (seatId?: string) => void;
  readonly scrollSeatColumnToHeading: (
    seatKey: string,
    targetKey: string,
    targetHeadingId?: string,
  ) => boolean;
  readonly recordColumnScrollTop: (seatId: string, scrollTop: number) => void;
  readonly getColumnScrollTop: (seatKey: string) => number | null;
}

export function useCouncilColumnScroll({
  scopeKey,
  viewMode,
  openSeats,
  hydrationOutcomes,
  isSeatHydrationPending,
  hasRetainedOpenColumns,
  freezeOpenColumnsPatch,
  retryHydrationJumpRef,
}: UseCouncilColumnScrollOptions): UseCouncilColumnScrollResult {
  const [queuedJump, setQueuedJump] = useState<QueuedColumnJump | null>(null);
  const columnScrollRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const restoredScrollScopeByNodeRef = useRef<WeakMap<HTMLDivElement, string>>(new WeakMap());
  const queuedJumpRef = useRef<QueuedColumnJump | null>(null);
  const retryPendingJumpRef = useRef<(() => boolean) | null>(null);
  const jumpSeqRef = useRef(0);
  const pendingScrollsRef = useRef<{
    readonly generation: number;
    readonly topBySeatId: Map<string, number>;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  const flushColumnScrolls = useCallback(() => {
    const pending = pendingScrollsRef.current;
    if (pending === null) return;
    clearTimeout(pending.timer);
    pendingScrollsRef.current = null;
    if (pending.generation !== getCouncilCacheGeneration()) return;
    patchCouncilScopeMemory(scopeKey, {
      columnScrollTopBySeatId: {
        ...readCouncilScopeMemory(scopeKey)?.columnScrollTopBySeatId,
        ...Object.fromEntries(pending.topBySeatId),
      },
    });
  }, [scopeKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- saves pending scroll offsets before their scope or the whole view goes away
  useLayoutEffect(() => flushColumnScrolls, [flushColumnScrolls]);

  /** Scroll events outpace frames, so offsets are saved once the column settles. */
  const queueColumnScrollSave = useCallback(
    (seatId: string, scrollTop: number) => {
      const pending = pendingScrollsRef.current;
      if (pending !== null) clearTimeout(pending.timer);
      pendingScrollsRef.current = {
        generation: pending?.generation ?? getCouncilCacheGeneration(),
        topBySeatId: (pending?.topBySeatId ?? new Map<string, number>()).set(seatId, scrollTop),
        timer: setTimeout(flushColumnScrolls, COLUMN_SCROLL_SAVE_DELAY_MS),
      };
    },
    [flushColumnScrolls],
  );

  const recordColumnScrollTop = useCallback(
    (seatId: string, scrollTop: number) => {
      pendingScrollsRef.current?.topBySeatId.delete(seatId);
      const saved = readCouncilScopeMemory(scopeKey)?.columnScrollTopBySeatId;
      if (saved?.[seatId] === scrollTop) return;
      patchCouncilScopeMemory(scopeKey, {
        columnScrollTopBySeatId: { ...saved, [seatId]: scrollTop },
      });
    },
    [scopeKey],
  );

  const queueColumnJump = useCallback(
    (jump: Omit<QueuedColumnJump, "id" | "scopeKey">) => {
      const next: QueuedColumnJump = {
        ...jump,
        id: ++jumpSeqRef.current,
        scopeKey,
      };
      queuedJumpRef.current = next;
      setQueuedJump(next);
    },
    [scopeKey],
  );

  const cancelQueuedJump = useCallback((seatId?: string) => {
    if (seatId !== undefined && queuedJumpRef.current?.seatId !== seatId) return;
    queuedJumpRef.current = null;
    setQueuedJump(null);
  }, []);

  const scrollSeatColumnToHeading = useCallback(
    (seatKey: string, targetKey: string, targetHeadingId?: string): boolean => {
      const containerEl = columnScrollRefs.current.get(seatKey);
      if (!containerEl) return false;
      const headingEl = findHeadingElementInContainer(containerEl, targetKey, targetHeadingId);
      if (!headingEl) return false;
      scrollElementIntoContainer(containerEl, headingEl);
      return true;
    },
    [],
  );

  const registerColumnScrollNode = useCallback((seatKey: string, node: HTMLDivElement | null) => {
    if (node) {
      columnScrollRefs.current.set(seatKey, node);
    } else {
      columnScrollRefs.current.delete(seatKey);
    }
  }, []);

  const handleColumnScroll = useCallback(
    (seat: ResolvedCouncilSeat, scrollEl: HTMLDivElement) => {
      const seatId = seat.entry.subagentId;
      if (queuedJumpRef.current?.seatId === seatId) cancelQueuedJump(seatId);
      restoredScrollScopeByNodeRef.current.set(scrollEl, `${scopeKey ?? ""}:${seatId}`);
      if (!hasRetainedOpenColumns) {
        patchCouncilScopeMemory(scopeKey, freezeOpenColumnsPatch());
      }
      queueColumnScrollSave(seatId, scrollEl.scrollTop);
    },
    [
      cancelQueuedJump,
      freezeOpenColumnsPatch,
      hasRetainedOpenColumns,
      queueColumnScrollSave,
      scopeKey,
    ],
  );

  const getColumnScrollTop = useCallback(
    (seatKey: string): number | null => columnScrollRefs.current.get(seatKey)?.scrollTop ?? null,
    [],
  );

  const activeQueuedJump = useMemo(
    () =>
      queuedJump !== null &&
      viewMode === "columns" &&
      queuedJump.scopeKey === scopeKey &&
      openSeats.some((seat) => seat.entry.subagentId === queuedJump.seatId)
        ? queuedJump
        : null,
    [openSeats, queuedJump, scopeKey, viewMode],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- applies explicit queued column jumps once the column, structured findings, or Markdown heading commits, taking priority over saved offsets
  useEffect(() => {
    if (activeQueuedJump === null) {
      if (
        queuedJumpRef.current !== null &&
        (viewMode !== "columns" ||
          queuedJumpRef.current.scopeKey !== scopeKey ||
          !openSeats.some((seat) => seat.entry.subagentId === queuedJumpRef.current?.seatId))
      ) {
        queuedJumpRef.current = null;
      }
      retryPendingJumpRef.current = null;
      retryHydrationJumpRef.current = null;
      return;
    }
    if (queuedJumpRef.current?.id !== activeQueuedJump.id) {
      retryPendingJumpRef.current = null;
      retryHydrationJumpRef.current = null;
      return;
    }
    const targetSeat = openSeats.find((seat) => seat.entry.subagentId === activeQueuedJump.seatId);
    if (targetSeat === undefined) {
      queuedJumpRef.current = null;
      retryPendingJumpRef.current = null;
      retryHydrationJumpRef.current = null;
      return;
    }
    const containerEl = columnScrollRefs.current.get(targetSeat.entry.key);
    if (!containerEl) return;

    const restoreKey = `${scopeKey ?? ""}:${targetSeat.entry.subagentId}`;
    restoredScrollScopeByNodeRef.current.set(containerEl, restoreKey);

    const tryApply = (): boolean => {
      if (queuedJumpRef.current?.id !== activeQueuedJump.id) {
        return true;
      }
      const resolution = resolveJumpTarget(
        containerEl,
        targetSeat,
        activeQueuedJump,
        isSeatHydrationPending(targetSeat),
      );
      if (resolution.status === "wait") {
        return false;
      }
      if (resolution.status === "found") {
        scrollElementIntoContainer(containerEl, resolution.element);
      } else {
        containerEl.scrollTop = 0;
      }
      recordColumnScrollTop(targetSeat.entry.subagentId, containerEl.scrollTop);
      // Refresh the passage hash once initial hydration for the same version commits.
      const passage = readCouncilScopeMemory(scopeKey)?.passage;
      if (
        passage?.seatId === targetSeat.entry.subagentId &&
        passage.metaFp === targetSeat.version.metaFp &&
        passage.contentHash !== targetSeat.version.contentHash
      ) {
        patchCouncilScopeMemory(scopeKey, {
          passage: {
            ...passage,
            contentHash: targetSeat.version.contentHash,
            hadReport: hasReadableEvidence(targetSeat),
          },
        });
      }
      queuedJumpRef.current = null;
      retryPendingJumpRef.current = null;
      retryHydrationJumpRef.current = null;
      return true;
    };

    if (tryApply()) return;
    retryPendingJumpRef.current = tryApply;
    const retryForSeat = (seatId: string) => {
      if (queuedJumpRef.current?.seatId === seatId) {
        retryPendingJumpRef.current?.();
      }
    };
    retryHydrationJumpRef.current = retryForSeat;
    const observer = observeElementUntil(containerEl, tryApply);
    return () => {
      observer?.disconnect();
      if (retryPendingJumpRef.current === tryApply) {
        retryPendingJumpRef.current = null;
      }
      if (retryHydrationJumpRef.current === retryForSeat) {
        retryHydrationJumpRef.current = null;
      }
    };
  }, [
    activeQueuedJump,
    isSeatHydrationPending,
    openSeats,
    recordColumnScrollTop,
    retryHydrationJumpRef,
    scopeKey,
    viewMode,
  ]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores saved scroll offset or focused real heading once per mounted seat column unless superseded by an explicit jump
  useEffect(() => {
    if (viewMode !== "columns") return;
    flushColumnScrolls();
    const memory = readCouncilScopeMemory(scopeKey);
    if (!memory) return;
    const scrollBySeatId = memory.columnScrollTopBySeatId;
    const focusedHeadings = memory.focusedHeadingBySeatId;
    const savedPassage = memory.passage ?? null;
    const observers: MutationObserver[] = [];

    for (const seat of openSeats) {
      const seatId = seat.entry.subagentId;
      if (
        queuedJumpRef.current !== null &&
        queuedJumpRef.current.scopeKey === scopeKey &&
        queuedJumpRef.current.seatId === seatId
      ) {
        continue;
      }
      const containerEl = columnScrollRefs.current.get(seat.entry.key);
      if (!containerEl) continue;
      const restoreKey = `${scopeKey ?? ""}:${seatId}`;
      if (restoredScrollScopeByNodeRef.current.get(containerEl) === restoreKey) {
        continue;
      }

      // An explicit jump or the reader's own scroll wins over a restore still waiting for content.
      const isSuperseded = () =>
        queuedJumpRef.current?.seatId === seatId ||
        restoredScrollScopeByNodeRef.current.get(containerEl) === restoreKey;

      // Read from state because a failed fetch settles without changing the seats.
      const fetchFailed = seat.fetchKey !== null && hydrationOutcomes[seat.fetchKey] === "failed";
      const savedTop = scrollBySeatId?.[seatId];
      if (savedTop !== undefined) {
        const tryRestoreScroll = (): boolean => {
          if (isSuperseded()) return true;
          containerEl.scrollTop = savedTop;
          // Settled content that fits its column has nowhere to scroll, so later growth is the reader's own.
          const fitsColumn =
            (fetchFailed || !isSeatHydrationPending(seat)) &&
            (seat.markdown.trim().length === 0 || getCachedWordsMarkdown() !== null) &&
            containerEl.scrollHeight <= containerEl.clientHeight;
          if (savedTop === 0 || containerEl.scrollTop > 0 || fitsColumn) {
            restoredScrollScopeByNodeRef.current.set(containerEl, restoreKey);
            return true;
          }
          return false;
        };
        if (!tryRestoreScroll()) {
          const observer = observeElementUntil(containerEl, tryRestoreScroll);
          if (observer) observers.push(observer);
        }
        continue;
      }

      const savedHeading =
        focusedHeadings?.[seatId] ??
        (savedPassage?.seatId === seatId && savedPassage.headingKey !== undefined
          ? { id: savedPassage.headingId, normalizedKey: savedPassage.headingKey }
          : null);
      if (savedHeading === null) {
        restoredScrollScopeByNodeRef.current.set(containerEl, restoreKey);
        continue;
      }

      const tryRestoreHeading = (): boolean => {
        if (isSuperseded()) return true;
        const headingEl = findHeadingElementInContainer(
          containerEl,
          savedHeading.normalizedKey,
          savedHeading.id,
        );
        if (headingEl !== null) {
          scrollElementIntoContainer(containerEl, headingEl);
          restoredScrollScopeByNodeRef.current.set(containerEl, restoreKey);
          return true;
        }
        const expected = hasExpectedMarkdownHeading(
          seat.headings,
          savedHeading.normalizedKey,
          savedHeading.id,
        );
        if (!expected && !(isSeatHydrationPending(seat) && lacksWholeReport(seat.entry))) {
          restoredScrollScopeByNodeRef.current.set(containerEl, restoreKey);
          return true;
        }
        return false;
      };

      if (!tryRestoreHeading()) {
        const observer = observeElementUntil(containerEl, tryRestoreHeading);
        if (observer) observers.push(observer);
      }
    }

    return () => {
      for (const observer of observers) observer.disconnect();
    };
  }, [
    flushColumnScrolls,
    hydrationOutcomes,
    isSeatHydrationPending,
    openSeats,
    scopeKey,
    viewMode,
  ]);

  return {
    registerColumnScrollNode,
    handleColumnScroll,
    queueColumnJump,
    cancelQueuedJump,
    scrollSeatColumnToHeading,
    recordColumnScrollTop,
    getColumnScrollTop,
  };
}

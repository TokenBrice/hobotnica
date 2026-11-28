import type {
  WireOrchestrationV2SubagentSummary,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowDownToLine, Check, Columns2, Copy, Link2, PanelLeft, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ForwardedShortcutEvent, LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildCouncilCompareDigest,
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  parseCouncilVerdict,
  resolveCompareCandidateKeys,
  selectFleetAgentsForThread,
  type CouncilVerdictKind,
  type CouncilVerdictSummary,
  type FleetAgentEntry,
  type MarkdownHeadingAnchor,
} from "../state/fleetReducer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { HALF_TILE_BREAKPOINT_PX } from "../state/workspaceLayout.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface CouncilCompareProps {
  readonly threadId: string;
  readonly showNavToggle?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly onInsertIntoComposer?: ((digestMarkdown: string) => void) | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const MAX_OPEN_COLUMNS = 3;

const PRIORITY_HEADING_KEYS: ReadonlyArray<string> = [
  "verdict",
  "overall verdict",
  "summary",
  "blockers",
  "blocker",
  "majors",
  "major",
  "major findings",
  "minors",
  "minor",
  "nits",
  "recommendations",
];

interface ResolvedCouncilSeat {
  readonly entry: FleetAgentEntry;
  readonly markdown: string;
  readonly verdict: CouncilVerdictSummary;
  readonly headings: ReadonlyArray<MarkdownHeadingAnchor>;
}

interface SyncSectionPill {
  readonly key: string;
  readonly label: string;
}

function readIsHalfTileViewport(): boolean {
  if (typeof globalThis.window?.innerWidth === "number") {
    return globalThis.window.innerWidth <= HALF_TILE_BREAKPOINT_PX;
  }
  return false;
}

function defaultOpenColumnCount(): number {
  if (typeof globalThis.window?.innerWidth === "number") {
    return globalThis.window.innerWidth >= 1536 ? 3 : 2;
  }
  return 2;
}

function formatModelEffort(entry: FleetAgentEntry): string | null {
  if (entry.model && entry.effort) return `${entry.model} · ${entry.effort}`;
  if (entry.model) return entry.model;
  if (entry.effort) return entry.effort;
  return null;
}

export { resolveCompareCandidateKeys } from "../state/fleetReducer.ts";

function verdictBadgeClasses(kind: CouncilVerdictKind): string {
  switch (kind) {
    case "block":
      return "bg-[var(--status-failed-surface)] text-[var(--status-failed)]";
    case "approve":
      return "bg-[var(--status-success-surface)] text-[var(--status-success)]";
    case "changes":
    case "warning":
      return "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]";
    case "neutral":
      return "bg-[var(--surface-subtle)] text-[var(--ink-muted)]";
  }
}

function findHeadingElementInContainer(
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
    const rawText = (node.textContent ?? "").trim();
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

function scrollHeadingIntoContainer(containerEl: HTMLElement, headingEl: HTMLElement): void {
  if (typeof headingEl.scrollIntoView === "function") {
    headingEl.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  const containerRect = containerEl.getBoundingClientRect();
  const headingRect = headingEl.getBoundingClientRect();
  const nextTop =
    headingRect.top !== 0 || containerRect.top !== 0
      ? containerEl.scrollTop + (headingRect.top - containerRect.top)
      : headingEl.offsetTop;
  containerEl.scrollTop = Math.max(0, nextTop);
}

function buildSectionSyncPills(
  openSeats: ReadonlyArray<ResolvedCouncilSeat>,
): ReadonlyArray<SyncSectionPill> {
  const collected: Array<{
    readonly key: string;
    readonly label: string;
    readonly priority: number;
  }> = [];
  const anchorsSeen: MarkdownHeadingAnchor[] = [];

  for (const seat of openSeats) {
    for (const heading of seat.headings) {
      if (heading.normalizedKey.length === 0) continue;
      if (findMatchingHeadingKey(anchorsSeen, heading.normalizedKey) !== null) {
        continue;
      }
      anchorsSeen.push(heading);
      const exactIdx = PRIORITY_HEADING_KEYS.findIndex(
        (priorityKey) =>
          priorityKey === heading.normalizedKey ||
          findMatchingHeadingKey([heading], priorityKey) !== null,
      );
      collected.push({
        key: heading.normalizedKey,
        label: heading.text,
        priority: exactIdx === -1 ? PRIORITY_HEADING_KEYS.length : exactIdx,
      });
    }
  }

  return collected
    .toSorted((left, right) => left.priority - right.priority)
    .map(({ key, label }) => ({ key, label }));
}

export function CouncilCompare({
  threadId,
  showNavToggle,
  onOpenNav,
  onInsertIntoComposer,
  onOpenImage,
}: CouncilCompareProps) {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const subagentTelemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>> =
    useCockpitStore((state) => state.subagentTelemetryByKey);
  const subagentsCache = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId] ?? null,
  );
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === threadId ? state.activeThread.projection : null,
  );
  const shell = useCockpitStore((state) => state.shell);
  const pinnedKeys = useCockpitStore(
    (state) => state.pinnedCompareKeysByThreadId[threadId] ?? EMPTY_STRINGS,
  );
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const updateThreadDraft = useCockpitStore((state) => state.updateThreadDraft);
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  const [isHalfTileViewport, setIsHalfTileViewport] = useState(readIsHalfTileViewport);
  const [columnSelection, setColumnSelection] = useState<{
    readonly openKeys: ReadonlyArray<string>;
    readonly notice: string | null;
  }>({ openKeys: [], notice: null });
  const [hydratedMarkdownByItemId, setHydratedMarkdownByItemId] = useState<
    Readonly<Record<string, string>>
  >({});
  const [activeSyncHeadingKey, setActiveSyncHeadingKey] = useState<string | null>(null);
  const [focusedHeadingBySeat, setFocusedHeadingBySeat] = useState<
    Readonly<Record<string, { readonly id: string; readonly normalizedKey: string }>>
  >({});
  const [copiedDigest, setCopiedDigest] = useState(false);

  const mountedRef = useRef(true);
  const activeThreadIdRef = useRef(threadId);
  const inFlightHydrationIdsRef = useRef<Set<string>>(new Set());
  const completedHydrationIdsRef = useRef<Set<string>>(new Set());
  const failedHydrationIdsRef = useRef<Set<string>>(new Set());
  const prevConnectionStateRef = useRef(connectionState);
  const columnScrollRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const projectRoot =
    projection?.thread.worktreePath ??
    (projection ? (shell.projectsById[projection.thread.projectId]?.workspaceRoot ?? null) : null);

  const allAgents = useMemo(
    () =>
      selectFleetAgentsForThread({
        threadId,
        telemetryByKey: subagentTelemetryByKey,
        summaries: subagentsCache?.entries ?? EMPTY_SUMMARIES,
        projection,
      }),
    [projection, subagentTelemetryByKey, subagentsCache?.entries, threadId],
  );

  const candidateEntries = useMemo<ReadonlyArray<FleetAgentEntry>>(() => {
    const candidateKeys = resolveCompareCandidateKeys(allAgents, pinnedKeys);
    if (candidateKeys.length === 0) return [];
    const byKey = new Map(allAgents.map((agent) => [agent.key, agent]));
    return candidateKeys
      .map((key) => byKey.get(key))
      .filter((entry): entry is FleetAgentEntry => entry !== undefined);
  }, [allAgents, pinnedKeys]);

  const seats = useMemo<ReadonlyArray<ResolvedCouncilSeat>>(
    () =>
      candidateEntries.map((entry) => {
        const hydrated =
          entry.turnItemId !== null ? (hydratedMarkdownByItemId[entry.turnItemId] ?? null) : null;
        const markdown = hydrated ?? entry.fullResult ?? entry.resultPreview ?? "";
        return {
          entry,
          markdown,
          verdict: parseCouncilVerdict(markdown),
          headings: extractMarkdownHeadings(markdown),
        };
      }),
    [candidateEntries, hydratedMarkdownByItemId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks viewport width to surface the narrow-mode navigation opener
  useEffect(() => {
    if (showNavToggle !== undefined) return;
    const handleResize = () => {
      setIsHalfTileViewport(readIsHalfTileViewport());
    };
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, [showNavToggle]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so in-flight hydrations ignore updates only after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets per-thread hydration tracking when switching compare thread
  useEffect(() => {
    activeThreadIdRef.current = threadId;
    inFlightHydrationIdsRef.current.clear();
    completedHydrationIdsRef.current.clear();
    failedHydrationIdsRef.current.clear();
  }, [threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates omitted subagent results via unary getTurnItem and retries failed fetches upon reconnect without aborting on telemetry ticks
  useEffect(() => {
    const reconnected =
      connectionState === "connected" && prevConnectionStateRef.current !== "connected";
    prevConnectionStateRef.current = connectionState;
    if (reconnected) {
      failedHydrationIdsRef.current.clear();
    }

    const missingItems = candidateEntries.filter(
      (entry) =>
        entry.fullResult === null &&
        entry.turnItemId !== null &&
        !inFlightHydrationIdsRef.current.has(entry.turnItemId) &&
        !completedHydrationIdsRef.current.has(entry.turnItemId) &&
        !failedHydrationIdsRef.current.has(entry.turnItemId),
    );
    if (missingItems.length === 0) return;

    const requestThreadId = threadId;
    for (const entry of missingItems) {
      const itemId = entry.turnItemId!;
      inFlightHydrationIdsRef.current.add(itemId);
      void getTurnItem(requestThreadId, itemId)
        .then((res) => {
          inFlightHydrationIdsRef.current.delete(itemId);
          if (!mountedRef.current || activeThreadIdRef.current !== requestThreadId) return;
          completedHydrationIdsRef.current.add(itemId);
          if (res.item?.type !== "subagent" || !res.item.result) return;
          const resultText = res.item.result;
          setHydratedMarkdownByItemId((prev) =>
            prev[itemId] === resultText ? prev : { ...prev, [itemId]: resultText },
          );
        })
        .catch(() => {
          inFlightHydrationIdsRef.current.delete(itemId);
          if (!mountedRef.current || activeThreadIdRef.current !== requestThreadId) return;
          failedHydrationIdsRef.current.add(itemId);
        });
    }
  }, [candidateEntries, connectionState, getTurnItem, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes Council Compare takeover when Escape is pressed
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setCompareOpen(false);
      }
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [setCompareOpen]);

  const effectiveOpenKeys = useMemo<ReadonlyArray<string>>(() => {
    const candidateKeySet = new Set(seats.map((seat) => seat.entry.key));
    const retained = columnSelection.openKeys.filter((key) => candidateKeySet.has(key));
    if (retained.length > 0) {
      return retained.slice(-MAX_OPEN_COLUMNS);
    }
    const defaultCount = Math.min(defaultOpenColumnCount(), MAX_OPEN_COLUMNS, seats.length);
    return seats.slice(0, defaultCount).map((seat) => seat.entry.key);
  }, [columnSelection.openKeys, seats]);

  const openKeySet = useMemo(() => new Set(effectiveOpenKeys), [effectiveOpenKeys]);

  const openSeats = useMemo(
    () =>
      effectiveOpenKeys
        .map((key) => seats.find((seat) => seat.entry.key === key))
        .filter((seat): seat is ResolvedCouncilSeat => seat !== undefined),
    [effectiveOpenKeys, seats],
  );

  const sectionSyncPills = useMemo(() => buildSectionSyncPills(openSeats), [openSeats]);

  const handleToggleSeat = (seatKey: string) => {
    setColumnSelection((prev) => {
      const candidateKeySet = new Set(seats.map((seat) => seat.entry.key));
      const retained = prev.openKeys.filter((key) => candidateKeySet.has(key));
      const base = retained.length > 0 ? retained.slice(-MAX_OPEN_COLUMNS) : effectiveOpenKeys;

      if (base.includes(seatKey)) {
        if (base.length <= 1) return prev;
        return {
          openKeys: base.filter((key) => key !== seatKey),
          notice: null,
        };
      }
      if (base.length >= MAX_OPEN_COLUMNS) {
        const displacedKey = base[0];
        const displacedSeat = seats.find((seat) => seat.entry.key === displacedKey);
        return {
          openKeys: [...base.slice(1), seatKey],
          notice: displacedSeat
            ? `Showing ${MAX_OPEN_COLUMNS} of ${seats.length}: replaced oldest column (${displacedSeat.entry.title})`
            : `Showing ${MAX_OPEN_COLUMNS} of ${seats.length}: replaced oldest column`,
        };
      }
      return {
        openKeys: [...base, seatKey],
        notice: null,
      };
    });
  };

  const scrollSeatColumnToHeading = useCallback(
    (seatKey: string, targetKey: string, targetHeadingId?: string): boolean => {
      const containerEl = columnScrollRefs.current.get(seatKey);
      if (!containerEl) return false;
      const headingEl = findHeadingElementInContainer(containerEl, targetKey, targetHeadingId);
      if (!headingEl) return false;
      scrollHeadingIntoContainer(containerEl, headingEl);
      return true;
    },
    [],
  );

  const handleSyncAllToSection = useCallback(
    (targetKey: string) => {
      setActiveSyncHeadingKey(targetKey);
      for (const seat of openSeats) {
        const matchedKey = findMatchingHeadingKey(seat.headings, targetKey) ?? targetKey;
        scrollSeatColumnToHeading(seat.entry.key, matchedKey);
      }
    },
    [openSeats, scrollSeatColumnToHeading],
  );

  const handleColumnOutlineClick = (seatKey: string, heading: MarkdownHeadingAnchor) => {
    setFocusedHeadingBySeat((prev) => ({
      ...prev,
      [seatKey]: { id: heading.id, normalizedKey: heading.normalizedKey },
    }));
    scrollSeatColumnToHeading(seatKey, heading.normalizedKey, heading.id);
  };

  const handleCopyDigest = () => {
    const digest = buildCouncilCompareDigest(openSeats);
    if (!digest) return;
    void globalThis.navigator?.clipboard?.writeText(digest).then(() => {
      setCopiedDigest(true);
      setTimeout(() => setCopiedDigest(false), 1600);
    });
  };

  const handleInsertDigest = () => {
    const digest = buildCouncilCompareDigest(openSeats);
    if (digest) {
      if (onInsertIntoComposer) {
        onInsertIntoComposer(digest);
      } else {
        updateThreadDraft(threadId, (current) => ({
          ...current,
          text: current.text.trim().length > 0 ? `${current.text.trimEnd()}\n\n${digest}` : digest,
          updatedAtMs: Date.now(),
        }));
      }
    }
    setCompareOpen(false);
  };

  const shouldShowNavToggle = showNavToggle ?? (onOpenNav !== undefined || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));
  const visibleCount = openSeats.length;

  const columnGridClass =
    visibleCount <= 1
      ? "grid-cols-1"
      : visibleCount === 2
        ? "grid-cols-1 lg:grid-cols-2"
        : "grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3";

  return (
    <section
      aria-label="Council Compare"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-rail)]"
    >
      <header className="shrink-0 space-y-2.5 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {shouldShowNavToggle ? (
              <button
                type="button"
                aria-label="Open navigation rail (Alt+1)"
                onClick={handleOpenNav}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <PanelLeft className="h-4 w-4" />
              </button>
            ) : null}
            <Columns2 className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
            <h2 className="text-sm font-medium text-[var(--ink-primary)]">Council Compare</h2>
            <span className="tabular-nums font-mono text-xs text-[var(--ink-muted)]">
              Showing {visibleCount} of {seats.length}
              {seats.length > MAX_OPEN_COLUMNS ? ` · max ${MAX_OPEN_COLUMNS}` : ""}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              disabled={visibleCount === 0}
              onClick={handleCopyDigest}
              aria-label={`Copy digest for ${visibleCount} visible ${visibleCount === 1 ? "column" : "columns"}`}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              {copiedDigest ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedDigest ? "Copied" : `Copy Digest (${visibleCount} visible)`}
            </button>

            <button
              type="button"
              disabled={visibleCount === 0}
              onClick={handleInsertDigest}
              aria-label={`Insert digest for ${visibleCount} visible ${visibleCount === 1 ? "column" : "columns"} into Composer`}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--ink-primary)] px-3 text-xs font-medium text-[var(--surface-rail)] shadow-[var(--shadow-cta)] hover:opacity-90 disabled:opacity-40"
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              Insert Digest ({visibleCount} visible)
            </button>

            <button
              type="button"
              onClick={() => setCompareOpen(false)}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
              Close (Esc)
            </button>
          </div>
        </div>

        <div
          aria-label="Verdict strip"
          className="flex flex-wrap items-stretch gap-1.5 overflow-x-auto pb-0.5"
        >
          {seats.map((seat) => {
            const isOpen = openKeySet.has(seat.entry.key);
            const provider = seat.entry.providerDriver || seat.entry.providerInstanceId;
            const providerMeta = resolveProviderVisualMeta(provider);
            const modelEffort = formatModelEffort(seat.entry);

            return (
              <button
                key={seat.entry.key}
                type="button"
                aria-pressed={isOpen}
                data-verdict-seat-key={seat.entry.key}
                onClick={() => handleToggleSeat(seat.entry.key)}
                className={`flex max-w-[260px] cursor-pointer items-stretch gap-2 rounded-lg px-2 py-1.5 text-left ${
                  isOpen
                    ? "bg-[var(--surface-active)]"
                    : "bg-[var(--surface-subtle)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                <span
                  aria-hidden="true"
                  className="my-0.5 w-[2px] shrink-0 rounded-full"
                  style={{ backgroundColor: providerMeta.colorVar }}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="inline-flex shrink-0 items-center"
                        aria-label={providerMeta.label}
                      >
                        <ProviderIcon provider={provider} size={13} colored />
                      </span>
                      <span className="truncate text-xs font-medium text-[var(--ink-primary)]">
                        {seat.entry.title}
                      </span>
                    </span>
                    <span
                      className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9.5px] uppercase ${
                        isOpen ? "text-[var(--ink-primary)]" : "text-[var(--ink-muted)]"
                      }`}
                    >
                      {isOpen ? "visible" : "hidden"}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {modelEffort ? (
                      <span className="max-w-[130px] truncate font-mono text-[10px] text-[var(--ink-muted)]">
                        {modelEffort}
                      </span>
                    ) : null}
                    <span
                      className={`rounded-md px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${verdictBadgeClasses(seat.verdict.kind)}`}
                    >
                      {seat.verdict.label}
                    </span>
                    <span className="tabular-nums font-mono text-[10px] text-[var(--ink-muted)]">
                      B:{seat.verdict.blockersCount} M:{seat.verdict.majorsCount} m:
                      {seat.verdict.minorsCount}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {columnSelection.notice ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-subtle)] px-2.5 py-1 text-[11px] text-[var(--ink-secondary)]"
          >
            <span className="min-w-0 truncate font-mono">{columnSelection.notice}</span>
            <button
              type="button"
              aria-label="Dismiss column limit notice"
              onClick={() => setColumnSelection((prev) => ({ ...prev, notice: null }))}
              className="shrink-0 cursor-pointer rounded-md p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        {sectionSyncPills.length > 0 ? (
          <div
            aria-label="Heading section sync"
            className="flex flex-wrap items-center gap-1 border-t border-[var(--hairline-subtle)]/60 pt-2"
          >
            <span className="mr-1 inline-flex items-center gap-1 font-mono text-[10px] font-medium tracking-wider text-[var(--ink-muted)] uppercase">
              <Link2 className="h-3 w-3" />
              Jump all
            </span>
            {sectionSyncPills.map((pill) => {
              const active = activeSyncHeadingKey === pill.key;
              return (
                <button
                  key={pill.key}
                  type="button"
                  onClick={() => handleSyncAllToSection(pill.key)}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] ${
                    active
                      ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </header>

      {openSeats.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ink-muted)]">
          No seats available to compare on this thread yet.
        </div>
      ) : (
        <div className={`grid min-h-0 flex-1 gap-2.5 overflow-hidden p-3 ${columnGridClass}`}>
          {openSeats.map((seat) => {
            const provider = seat.entry.providerDriver || seat.entry.providerInstanceId;
            const providerMeta = resolveProviderVisualMeta(provider);
            const modelEffort = formatModelEffort(seat.entry);
            const focusedLocalHeading = focusedHeadingBySeat[seat.entry.key] ?? null;

            return (
              <article
                key={seat.entry.key}
                data-compare-column-key={seat.entry.key}
                className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
              >
                <div className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-panel)]/50 px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="inline-flex shrink-0 items-center"
                        aria-label={providerMeta.label}
                      >
                        <ProviderIcon provider={provider} size={14} colored />
                      </span>
                      <h3 className="truncate text-xs font-medium text-[var(--ink-primary)]">
                        {seat.entry.title}
                      </h3>
                      {modelEffort ? (
                        <span className="truncate font-mono text-[11px] text-[var(--ink-muted)]">
                          {modelEffort}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold ${verdictBadgeClasses(seat.verdict.kind)}`}
                      >
                        {seat.verdict.label}
                      </span>
                      {openSeats.length > 1 ? (
                        <button
                          type="button"
                          aria-label={`Hide ${seat.entry.title} column`}
                          onClick={() => handleToggleSeat(seat.entry.key)}
                          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {seat.headings.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {seat.headings.slice(0, 8).map((heading) => {
                        const isFocused = focusedLocalHeading?.id === heading.id;
                        return (
                          <button
                            key={heading.id}
                            type="button"
                            onClick={() => handleColumnOutlineClick(seat.entry.key, heading)}
                            className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[10.5px] ${
                              isFocused
                                ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                                : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                            }`}
                          >
                            {heading.text}
                          </button>
                        );
                      })}
                      {focusedLocalHeading !== null ? (
                        <button
                          type="button"
                          onClick={() => handleSyncAllToSection(focusedLocalHeading.normalizedKey)}
                          className="ml-auto cursor-pointer rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                        >
                          Sync all
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div
                  ref={(node) => {
                    if (node) {
                      columnScrollRefs.current.set(seat.entry.key, node);
                    } else {
                      columnScrollRefs.current.delete(seat.entry.key);
                    }
                  }}
                  data-compare-scroll-key={seat.entry.key}
                  className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
                >
                  {seat.markdown.trim().length > 0 ? (
                    <MarkdownContent
                      markdown={seat.markdown}
                      projectRoot={projectRoot}
                      onOpenImage={onOpenImage}
                    />
                  ) : (
                    <p className="text-xs text-[var(--ink-muted)]">No verdict output yet.</p>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

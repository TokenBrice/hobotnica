import { usePinnedSeatKeys } from "../state/usePinnedSeatKeys.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { formatWaveLabel } from "../state/fleetWaveLabel.ts";
import type {
  WireDelegatedStructuredResult,
  WireOrchestrationV2SubagentSummary,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Check,
  Columns2,
  Copy,
  Eye,
  Link2,
  List,
  PanelLeft,
  PanelLeftOpen,
  Pin,
  X,
} from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import "../styles/synaptic-council.css";
import { useT, type Translator } from "../i18n/index.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { useCopyFeedback } from "./useTimedFeedback.ts";

import {
  formatCompactTokens,
  type ForwardedShortcutEvent,
  type LightboxImage,
  isEditableElement,
  isImeKeyEvent,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildCouncilCompareDigest,
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  formatCouncilVerdictLabel,
  hasSplitVerdicts,
  parseCouncilVerdict,
  readCouncilReview,
  type CouncilDigestSeat,
  type CouncilVerdictKind,
  type MarkdownHeadingAnchor,
} from "../state/councilCompareHelpers.ts";
import {
  buildCouncilMatrix,
  computeCouncilRoundDelta,
  selectCouncilBlockerTargets,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
} from "../state/councilMatrix.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  formatSeatIdentityBadge,
  getCouncilCacheGeneration,
  isSeatResultSuperseded,
  patchCouncilScopeMemory,
  readCachedCouncilReport,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  resolveRecordedSeatIndex,
  subscribeCouncilScopeMemory,
  writeCachedCouncilReport,
  type CouncilReportChangeNotice,
  type CouncilViewMode,
  type SavedCouncilPassage,
  type SeatResultVersion,
} from "../state/councilSessionCache.ts";
import {
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
} from "../state/fleetReducer.ts";
import {
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../state/providerOptions.ts";
import { detectWorkingSetCollisions, formatCompactModelEffort } from "../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  describeAgentStatus,
  formatPausedReason,
  type AgentStatusDescription,
  resolveTotalTokens,
} from "../state/subagentFormat.ts";
import { parseWorkspaceDiffStat } from "../state/neuralTape.ts";
import {
  useElementSize,
  useIsHalfTileViewport,
  useViewportWidth,
} from "../state/useElementSize.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import {
  CouncilChangeNotices,
  CouncilHeroHeader,
  CouncilOverviewBar,
  CouncilRoundProgressionBar,
  CouncilStateGlyph,
  type CouncilBlockerJumpItem,
  type CouncilOverviewMarkSeat,
  type CouncilRoundTabItem,
  type CouncilVisualStateKind,
} from "./synaptic/CouncilHandoffParts.tsx";
import { DiffTapeBar } from "./synaptic/SynapticMeters.tsx";

const CouncilVerdictMatrix = retryableLazy(() =>
  import("./synaptic/CouncilVerdictMatrix.tsx").then((mod) => ({
    default: mod.CouncilVerdictMatrix,
  })),
);

export interface CouncilCompareProps {
  readonly threadId: string;
  readonly defaultViewMode?: CouncilViewMode | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly isSidebarCollapsed?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const SINGLE_COLUMN_MAX_WIDTH_PX = 780;
const TWO_COLUMN_MAX_WIDTH_PX = 1240;
const COLUMN_ICON_BUTTON_CLASS =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]";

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

interface ResolvedCouncilSeat extends CouncilDigestSeat {
  readonly seatIndex: number | null;
  readonly status: AgentStatusDescription;
  readonly hasFullReport: boolean;
  readonly headings: ReadonlyArray<MarkdownHeadingAnchor>;
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly metaFp: string;
  readonly version: SeatResultVersion;
}

interface SyncSectionPill {
  readonly key: string;
  readonly label: string;
  readonly matchCount: number;
}

function resolveMaxColumnsForWidth(widthPx: number): 1 | 2 | 3 {
  if (widthPx < SINGLE_COLUMN_MAX_WIDTH_PX) return 1;
  if (widthPx < TWO_COLUMN_MAX_WIDTH_PX) return 2;
  return 3;
}

function verdictBadgeClasses(kind: CouncilVerdictKind): string {
  switch (kind) {
    case "block":
      return "border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] text-[var(--status-failed)]";
    case "approve":
      return "bg-[var(--status-success-surface)] text-[var(--status-success)]";
    case "changes":
    case "warning":
      return "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]";
    case "neutral":
      return "bg-[var(--surface-subtle)] text-[var(--ink-muted)]";
  }
}

function resolveSeatVisualState(seat: ResolvedCouncilSeat): CouncilVisualStateKind {
  if (seat.status.needsOperatorAttention)
    return seat.status.code === "NEEDS_APPROVAL" ? "approval" : "pending";
  if (seat.status.kind === "failed") return "failed";
  if (seat.status.isActive) return "pending";
  if (seat.verdict.kind === "block" || seat.verdict.blockersCount > 0) return "blocking";
  if (!seat.hasFullReport && seat.markdown.trim().length === 0 && !seat.review) return "pending";
  return "completed";
}

function resolveSeatBadge(
  seat: ResolvedCouncilSeat,
  t: Translator,
): {
  readonly label: string;
  readonly className: string;
  readonly glyph: CouncilVisualStateKind | null;
} {
  if (seat.status.kind === "failed") {
    return {
      label: t("Failed run"),
      className:
        "border border-dashed border-[var(--status-failed)]/55 bg-[var(--status-failed-surface)] text-[var(--status-failed)]",
      glyph: "failed",
    };
  }
  if (seat.status.kind === "stopped" || seat.status.kind === "interrupted") {
    return {
      label: seat.status.label,
      className: "bg-[var(--surface-subtle)] text-[var(--ink-muted)]",
      glyph: null,
    };
  }
  if (seat.status.kind === "paused") {
    return {
      label: t("Paused"),
      className: "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]",
      glyph: null,
    };
  }
  if (seat.status.needsOperatorAttention) {
    return {
      label: seat.status.label,
      className:
        seat.status.tone === "input"
          ? "border border-[var(--status-input)]/50 bg-[var(--status-input-surface)] text-[var(--status-input)]"
          : "border border-[var(--status-needs-you)]/50 bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]",
      glyph: seat.status.code === "NEEDS_APPROVAL" ? "approval" : "pending",
    };
  }
  if (seat.status.isActive) {
    return {
      label: t("Running"),
      className: "bg-[var(--status-working-surface)] text-[var(--status-working)]",
      glyph: "pending",
    };
  }
  const isBlocking = seat.verdict.kind === "block" || seat.verdict.blockersCount > 0;
  return {
    label: formatCouncilVerdictLabel(seat.verdict.label, t),
    className: verdictBadgeClasses(seat.verdict.kind),
    glyph: isBlocking ? "blocking" : seat.verdict.kind === "approve" ? "completed" : null,
  };
}

const FINDING_TONES = { blocker: "block", major: "changes", minor: "neutral" } as const;

function formatFindingPriority(priority: "blocker" | "major" | "minor", t: Translator): string {
  switch (priority) {
    case "blocker":
      return t("blocker");
    case "major":
      return t("major");
    case "minor":
      return t("minor");
  }
}

function ReviewDetails({ seat }: { readonly seat: ResolvedCouncilSeat }) {
  const t = useT("council");
  const { review, entry, markdown } = seat;
  if (!review) {
    if (seat.hasFullReport || !seat.status.isTerminal || entry.pause) return null;
    return (
      <p className="mb-2 font-mono text-2xs text-[var(--ink-muted)]">
        {markdown ? t("Preview only") : t("Report unavailable")}
      </p>
    );
  }

  return (
    <section
      aria-label={t("Review from {title}", { title: entry.title })}
      data-review-details="true"
      className="mb-3 text-xs wrap-anywhere"
    >
      <div className="font-mono text-2xs font-medium text-[var(--ink-muted)]">
        {review.findings
          ? t("Full review")
          : seat.hasFullReport
            ? t("Full report · Structured findings unavailable")
            : review.summary
              ? t("Summary only")
              : t("Findings unavailable")}
      </div>
      {review.findings?.length ? (
        <ul data-review-findings="true" className="divide-y divide-[var(--hairline-subtle)]">
          {review.findings.map(({ priority, issue, source, fix }) => (
            <li
              key={`${priority}:${source}:${issue}`}
              data-finding-priority={priority}
              className="space-y-1 py-2"
            >
              <div className="flex items-start gap-2">
                <span
                  className={`shrink-0 rounded-[var(--radius-chip)] px-1.5 py-0.5 font-mono text-2xs capitalize ${verdictBadgeClasses(FINDING_TONES[priority])}`}
                >
                  {formatFindingPriority(priority, t)}
                </span>
                <span className="font-medium text-[var(--ink-primary)]">{issue}</span>
              </div>
              {source ? (
                <div className="font-mono text-2xs text-[var(--ink-muted)]">{source}</div>
              ) : null}
              {fix ? (
                <p className="text-[var(--ink-secondary)]">{t("Fix: {fix}", { fix })}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {review.summary && review.summary !== markdown.trim() ? (
        <p className="mt-1 text-[var(--ink-secondary)]">{review.summary}</p>
      ) : null}
    </section>
  );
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

function scrollElementIntoContainer(containerEl: HTMLElement, targetEl: HTMLElement): void {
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

interface QueuedColumnJump {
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
      (seat.entry.structuredVerdict !== undefined || seat.entry.fullResult === null);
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

  if (hydrationPending && seat.entry.fullResult === null) {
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

function selectDefaultOpenSeats(
  seats: ReadonlyArray<ResolvedCouncilSeat>,
  widthPx: number,
): ReadonlyArray<ResolvedCouncilSeat> {
  const maxCols = resolveMaxColumnsForWidth(widthPx);
  const defaultTarget = widthPx >= 1536 ? 3 : 2;
  const defaultCount = Math.min(defaultTarget, maxCols, seats.length);
  // Rank initially projected blockers first; seeded open IDs keep columns stable on later updates.
  const isProjectedBlocker = ({ entry }: ResolvedCouncilSeat) =>
    entry.structuredVerdict?.verdict === "block" ||
    (entry.structuredVerdict?.blockersCount ?? 0) > 0;
  return seats
    .toSorted((a, b) => Number(isProjectedBlocker(b)) - Number(isProjectedBlocker(a)))
    .slice(0, defaultCount);
}

function buildSectionSyncPills(
  openSeats: ReadonlyArray<ResolvedCouncilSeat>,
): ReadonlyArray<SyncSectionPill> {
  const collected: Array<{
    readonly key: string;
    readonly label: string;
    readonly priority: number;
    readonly matchCount: number;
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
      const matchCount = openSeats.reduce(
        (count, candidate) =>
          count +
          (findMatchingHeadingKey(candidate.headings, heading.normalizedKey) !== null ? 1 : 0),
        0,
      );
      collected.push({
        key: heading.normalizedKey,
        label: heading.text,
        priority: exactIdx === -1 ? PRIORITY_HEADING_KEYS.length : exactIdx,
        matchCount,
      });
    }
  }

  return collected
    .toSorted((left, right) => left.priority - right.priority)
    .map(({ key, label, matchCount }) => ({ key, label, matchCount }));
}

interface CompareScope {
  readonly kind: "pinned" | "wave" | "partial" | "mixed";
  readonly label: string;
}

/** Names exactly which seats are compared so pinned and wave scopes are never confused. */
function describeCompareScope(
  allAgents: ReadonlyArray<FleetAgentEntry>,
  entries: ReadonlyArray<FleetAgentEntry>,
  pinnedKeys: ReadonlyArray<string>,
  t: Translator,
): CompareScope | null {
  if (entries.length === 0) return null;
  const keys = new Set(entries.map((entry) => entry.key));
  const count =
    keys.size === 1
      ? t("{count} seat", { count: keys.size })
      : t("{count} seats", { count: keys.size });
  const pinned = new Set(pinnedKeys.filter((key) => allAgents.some((agent) => agent.key === key)));
  if (pinned.size >= 2 && pinned.size === keys.size && [...pinned].every((key) => keys.has(key))) {
    return { kind: "pinned", label: t("Pinned · {seats}", { seats: count }) };
  }
  const waveIds = new Set(entries.map((entry) => entry.waveId));
  if (waveIds.size > 1) {
    return {
      kind: "mixed",
      label: `${count} · ${t("{count} waves", { count: waveIds.size })}`,
    };
  }
  const wave = groupFleetAgentsByWave(allAgents, "all").find((group) => waveIds.has(group.waveId));
  if (wave === undefined) return { kind: "mixed", label: count };
  return wave.agents.length === keys.size
    ? { kind: "wave", label: `${formatWaveLabel(wave)} · ${count}` }
    : {
        kind: "partial",
        label: t("{selected} of {total} in {wave}", {
          selected: keys.size,
          total: wave.agents.length,
          wave: formatWaveLabel(wave),
        }),
      };
}

interface ColumnLimitNotice {
  readonly maxColumns: number;
  readonly totalSeats: number;
  readonly displacedTitle: string | null;
}

function resolveTopicKeyForColumnHeading(
  matrix: CouncilMatrixData,
  seatKey: string,
  headingKey: string,
): string | null {
  if (headingKey.length === 0) return null;
  for (const row of matrix.rows) {
    if (row.cellsBySeatKey[seatKey]?.sourceHeadingKey === headingKey) {
      return row.topicKey;
    }
  }
  for (const row of matrix.rows) {
    if (row.topicKey === headingKey) return row.topicKey;
    const rowAnchor = extractMarkdownHeadings(`## ${row.topicLabel}`)[0];
    if (rowAnchor !== undefined && findMatchingHeadingKey([rowAnchor], headingKey) !== null) {
      return row.topicKey;
    }
  }
  const words = headingKey.split(" ");
  const bucketCandidate = words.some((word) =>
    ["blocker", "blockers", "blocking", "critical", "p0"].includes(word),
  )
    ? "bucket:blockers"
    : words.some((word) => ["major", "majors", "p1"].includes(word))
      ? "bucket:majors"
      : words.some((word) =>
            [
              "minor",
              "minors",
              "nit",
              "nits",
              "risk",
              "risks",
              "concern",
              "concerns",
              "p2",
            ].includes(word),
          )
        ? "bucket:minor-risks"
        : words.some((word) => ["summary", "overview", "conclusion"].includes(word))
          ? "bucket:summary"
          : null;
  if (bucketCandidate !== null && matrix.rows.some((row) => row.topicKey === bucketCandidate)) {
    return bucketCandidate;
  }
  return null;
}

// A large matrix would otherwise fire one raw report fetch per seat on open.
const MAX_REPORT_HYDRATIONS_IN_FLIGHT = 4;

export function CouncilCompare(props: CouncilCompareProps) {
  const generation = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    getCouncilCacheGeneration,
    getCouncilCacheGeneration,
  );
  return <CouncilSession key={`${generation}:${props.threadId}`} {...props} />;
}

function reportVersionKey(entry: FleetAgentEntry, metaFp: string) {
  return JSON.stringify([entry.subagentId, entry.turnItemId, metaFp]);
}

function CouncilSession({
  threadId,
  defaultViewMode = "observatory",
  showNavToggle,
  isSidebarCollapsed = false,
  onOpenNav,
  onOpenImage,
}: CouncilCompareProps) {
  const t = useT("council");
  const threadTitle = useCockpitStore(
    (state) =>
      (state.activeThread.threadId === threadId
        ? state.activeThread.projection?.thread.title
        : null) ??
      state.shell.threadsById[threadId]?.title ??
      null,
  );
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
  const compareSeatKeys = useCockpitStore(
    (state) => state.compareSeatKeysByThreadId[threadId] ?? EMPTY_STRINGS,
  );
  const pinnedKeys = usePinnedSeatKeys(threadId);
  const comparison = useCockpitStore((state) =>
    state.compareOrigin?.threadId === threadId ? state.compareOrigin : null,
  );
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setNavOverlayOpen = useCockpitStore((state) => state.setNavOverlayOpen);
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const setSelectedWaveIdForThread = useCockpitStore((state) => state.setSelectedWaveIdForThread);
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  const [columnNotice, setColumnNotice] = useState<ColumnLimitNotice | null>(null);
  const [hydratedReports, setHydratedReports] = useState<
    Readonly<
      Record<
        string,
        {
          readonly text: string | null;
          readonly review: CouncilDigestSeat["review"];
          readonly structuredResult: WireDelegatedStructuredResult | null;
          readonly contentHash: string;
        }
      >
    >
  >({});
  const [openOutlineBySeatKey, setOpenOutlineBySeatKey] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [queuedJump, setQueuedJump] = useState<QueuedColumnJump | null>(null);
  const { copied: copiedDigest, copy } = useCopyFeedback(1_600);

  const sectionRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const inFlightHydrationIdsRef = useRef<Map<string, symbol>>(new Map());
  const emptyHydrationIdsRef = useRef<Map<string, boolean>>(new Map());
  const completedHydrationIdsRef = useRef<Set<string>>(new Set());
  const failedHydrationIdsRef = useRef<Set<string>>(new Set());
  const prevConnectionStateRef = useRef(connectionState);
  const columnScrollRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const restoredScrollScopeByNodeRef = useRef<WeakMap<HTMLDivElement, string>>(new WeakMap());
  const queuedJumpRef = useRef<QueuedColumnJump | null>(null);
  const retryPendingJumpRef = useRef<(() => boolean) | null>(null);
  const jumpSeqRef = useRef(0);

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

  const { candidateEntries, unresolvedSeatKeys } = useMemo<{
    readonly candidateEntries: ReadonlyArray<FleetAgentEntry>;
    readonly unresolvedSeatKeys: ReadonlyArray<string>;
  }>(() => {
    const byKey = new Map(allAgents.map((agent) => [agent.key, agent]));
    const bySubagentId = new Map(allAgents.map((agent) => [agent.subagentId, agent]));
    if (compareSeatKeys.length > 0) {
      const resolved: FleetAgentEntry[] = [];
      const unresolved: string[] = [];
      const seenSubagentIds = new Set<string>();
      for (const key of compareSeatKeys) {
        const task =
          comparison && Object.hasOwn(comparison.tasks, key) ? comparison.tasks[key] : undefined;
        const entry =
          task !== undefined ? bySubagentId.get(task) : (byKey.get(key) ?? bySubagentId.get(key));
        if (entry === undefined) {
          unresolved.push(task ?? key);
        } else if (!seenSubagentIds.has(entry.subagentId)) {
          seenSubagentIds.add(entry.subagentId);
          resolved.push(entry);
        }
      }
      return {
        candidateEntries: resolved,
        unresolvedSeatKeys: unresolved,
      };
    }
    const candidateKeys = resolveCompareCandidateKeys(allAgents, pinnedKeys);
    return {
      candidateEntries: candidateKeys
        .map((key) => byKey.get(key))
        .filter((entry): entry is FleetAgentEntry => entry !== undefined),
      unresolvedSeatKeys: EMPTY_STRINGS,
    };
  }, [allAgents, compareSeatKeys, pinnedKeys, comparison]);

  // Keep scope key unset while explicitly requested keys are still hydrating from snapshot/pages.
  const isHydratingScope =
    unresolvedSeatKeys.length > 0 && (projection === null || subagentsCache?.loading === true);
  const scopeResolution = useMemo(
    () =>
      resolveCouncilScopeKey({
        threadId,
        candidateEntries,
        allAgents,
        unresolvedSeatKeys,
        isHydrating: isHydratingScope,
        originalWaveId: comparison?.waveId,
      }),
    [
      allAgents,
      candidateEntries,
      isHydratingScope,
      threadId,
      unresolvedSeatKeys,
      comparison?.waveId,
    ],
  );
  const scopeKey = scopeResolution?.key ?? null;

  const compareScope = useMemo(
    () => describeCompareScope(allAgents, candidateEntries, pinnedKeys, t),
    [allAgents, candidateEntries, pinnedKeys, t],
  );

  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(scopeKey),
    () => null,
  );

  const viewMode: CouncilViewMode = scopeMemory?.viewMode ?? defaultViewMode;
  const isAnalyticalView = viewMode !== "columns";

  const fleetT = useT("fleet");

  const chronologicalWaves = useMemo(
    () => groupFleetAgentsByWave(allAgents, "all").toReversed(),
    [allAgents],
  );
  const activeWaveId = scopeResolution?.kind === "wave" ? scopeResolution.waveId : null;
  const activeRoundIndex =
    activeWaveId === null
      ? -1
      : chronologicalWaves.findIndex((wave) => wave.waveId === activeWaveId);
  const currentRoundNumber = activeRoundIndex >= 0 ? activeRoundIndex + 1 : null;
  const previousRoundWave =
    activeRoundIndex > 0 ? (chronologicalWaves[activeRoundIndex - 1] ?? null) : null;
  const previousRoundNumber = previousRoundWave !== null ? activeRoundIndex : null;

  const resolveCouncilSeat = useCallback(
    (entry: FleetAgentEntry): ResolvedCouncilSeat => {
      const childShell =
        entry.childThreadId !== null ? (shell.threadsById[entry.childThreadId] ?? null) : null;
      const metaFp = computeSeatMetaFingerprint(entry);
      const cacheLookup =
        entry.turnItemId !== null
          ? readCachedCouncilReport(threadId, entry.subagentId, entry.turnItemId, metaFp)
          : null;
      const stateKey = entry.turnItemId !== null ? reportVersionKey(entry, metaFp) : null;
      const hydrated =
        cacheLookup ?? (stateKey !== null ? (hydratedReports[stateKey] ?? null) : null);
      const review = hydrated?.review ?? readCouncilReview(entry.structuredVerdict);
      const fullReport = hydrated?.text ?? entry.fullResult;
      const markdown = fullReport ?? review?.summary ?? entry.resultPreview ?? "";
      const contentHash =
        hydrated?.contentHash ??
        (fullReport !== null || review !== undefined
          ? computeReportContentHash(fullReport, review, hydrated?.structuredResult ?? null)
          : null);
      return {
        entry,
        seatIndex: resolveRecordedSeatIndex(entry),
        status: describeAgentStatus(entry, childShell, fleetT),
        markdown,
        review,
        hasFullReport:
          (review !== undefined && review.findings !== null) ||
          (fullReport !== null && fullReport.trim() !== review?.summary),
        verdict: review?.verdict ?? parseCouncilVerdict(markdown),
        headings: extractMarkdownHeadings(markdown),
        structuredResult: hydrated?.structuredResult ?? null,
        metaFp,
        version: { metaFp, contentHash },
      };
    },
    [fleetT, hydratedReports, shell.threadsById, threadId],
  );

  const seats = useMemo<ReadonlyArray<ResolvedCouncilSeat>>(
    () => candidateEntries.map(resolveCouncilSeat),
    [candidateEntries, resolveCouncilSeat],
  );

  const previousRoundSeats = useMemo<ReadonlyArray<ResolvedCouncilSeat>>(
    () => (previousRoundWave === null ? [] : previousRoundWave.agents.map(resolveCouncilSeat)),
    [previousRoundWave, resolveCouncilSeat],
  );

  const seatVersionsByKey = useMemo<ReadonlyMap<string, SeatResultVersion>>(
    () => new Map(seats.map((seat) => [seat.entry.key, seat.version])),
    [seats],
  );

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const isHalfTileViewport = useIsHalfTileViewport();
  const viewportWidth = useViewportWidth();
  const measuredSectionSize = useElementSize(sectionRef, {
    measurement: "rect",
    observeWindowResize: true,
  });
  const containerWidth = measuredSectionSize.width > 0 ? measuredSectionSize.width : viewportWidth;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- retire pending fetches before a different owner can commit
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestSeatsRef = useRef(seats);
  const liveReportKeysRef = useRef<ReadonlySet<string>>(new Set());
  const hydrationQueueRef = useRef<ReadonlyArray<ResolvedCouncilSeat>>([]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isImeKeyEvent(event) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isEditableElement(event.target) ||
        useCockpitStore.getState().navOverlayOpen
      ) {
        return;
      }
      event.preventDefault();
      setCompareOpen(false);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [setCompareOpen]);

  const maxColumns = resolveMaxColumnsForWidth(containerWidth);

  const { effectiveOpenKeys, hasRetainedOpenColumns } = useMemo<{
    readonly effectiveOpenKeys: ReadonlyArray<string>;
    readonly hasRetainedOpenColumns: boolean;
  }>(() => {
    const bySubagentId = new Map(seats.map((seat) => [seat.entry.subagentId, seat.entry.key]));
    const byKey = new Map(seats.map((seat) => [seat.entry.key, seat.entry.key]));
    const savedIds = scopeMemory?.openColumnSeatIds ?? [];
    const retained: string[] = [];
    for (const id of savedIds) {
      const resolvedKey = bySubagentId.get(id) ?? byKey.get(id);
      if (resolvedKey !== undefined && !retained.includes(resolvedKey)) {
        retained.push(resolvedKey);
      }
    }
    if (retained.length > 0) {
      return {
        effectiveOpenKeys: retained.slice(-maxColumns),
        hasRetainedOpenColumns: true,
      };
    }
    return {
      effectiveOpenKeys: selectDefaultOpenSeats(seats, containerWidth).map(
        (seat) => seat.entry.key,
      ),
      hasRetainedOpenColumns: false,
    };
  }, [containerWidth, maxColumns, scopeMemory?.openColumnSeatIds, seats]);

  const openKeySet = useMemo(() => new Set(effectiveOpenKeys), [effectiveOpenKeys]);

  const openSeats = useMemo(
    () =>
      effectiveOpenKeys
        .map((key) => seats.find((seat) => seat.entry.key === key))
        .filter((seat): seat is ResolvedCouncilSeat => seat !== undefined),
    [effectiveOpenKeys, seats],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- seeds initial Raw Columns task IDs into scope memory once ready so late projected verdicts cannot evict columns being read
  useEffect(() => {
    if (
      viewMode !== "columns" ||
      scopeKey === null ||
      isHydratingScope ||
      seats.length === 0 ||
      hasRetainedOpenColumns
    ) {
      return;
    }
    const rectWidth = sectionRef.current?.getBoundingClientRect().width ?? 0;
    const measuredWidth = rectWidth > 0 ? rectWidth : containerWidth;
    const initialSeatIds = selectDefaultOpenSeats(seats, measuredWidth).map(
      (seat) => seat.entry.subagentId,
    );
    if (initialSeatIds.length > 0) {
      patchCouncilScopeMemory(scopeKey, { openColumnSeatIds: initialSeatIds });
    }
  }, [containerWidth, hasRetainedOpenColumns, isHydratingScope, scopeKey, seats, viewMode]);

  const isSeatHydrationPending = useCallback(
    ({ entry, status, metaFp }: ResolvedCouncilSeat): boolean => {
      const itemId = entry.turnItemId;
      if (
        (entry.fullResult !== null && (entry.origin !== "app_owned" || !status.isTerminal)) ||
        itemId === null
      ) {
        return false;
      }
      if (readCachedCouncilReport(threadId, entry.subagentId, itemId, metaFp) !== null) {
        return false;
      }
      const hydrationKey = reportVersionKey(entry, metaFp);
      if (
        completedHydrationIdsRef.current.has(hydrationKey) ||
        failedHydrationIdsRef.current.has(hydrationKey)
      ) {
        return false;
      }
      const wasTerminal = emptyHydrationIdsRef.current.get(hydrationKey);
      if (wasTerminal !== undefined && (wasTerminal || !status.isTerminal)) {
        return false;
      }
      return true;
    },
    [threadId],
  );

  const recordColumnScrollTop = useCallback(
    (seatId: string, scrollTop: number) => {
      if (scopeKey === null) return;
      const prevScrolls = readCouncilScopeMemory(scopeKey)?.columnScrollTopBySeatId;
      if (prevScrolls?.[seatId] === scrollTop) return;
      patchCouncilScopeMemory(scopeKey, {
        columnScrollTopBySeatId: {
          ...prevScrolls,
          [seatId]: scrollTop,
        },
      });
    },
    [scopeKey],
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
      return;
    }
    if (queuedJumpRef.current?.id !== activeQueuedJump.id) {
      retryPendingJumpRef.current = null;
      return;
    }
    const targetSeat = openSeats.find((seat) => seat.entry.subagentId === activeQueuedJump.seatId);
    if (targetSeat === undefined) {
      queuedJumpRef.current = null;
      retryPendingJumpRef.current = null;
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
      if (scopeKey !== null) {
        const memory = readCouncilScopeMemory(scopeKey);
        const prevScrolls = memory?.columnScrollTopBySeatId;
        const patch: {
          columnScrollTopBySeatId?: Readonly<Record<string, number>>;
          passage?: SavedCouncilPassage;
        } = {};
        if (prevScrolls?.[targetSeat.entry.subagentId] !== containerEl.scrollTop) {
          patch.columnScrollTopBySeatId = {
            ...prevScrolls,
            [targetSeat.entry.subagentId]: containerEl.scrollTop,
          };
        }
        // Refresh the passage hash once initial hydration for the same version commits.
        if (
          memory?.passage?.seatId === targetSeat.entry.subagentId &&
          memory.passage.metaFp === targetSeat.version.metaFp &&
          memory.passage.contentHash !== targetSeat.version.contentHash
        ) {
          patch.passage = {
            ...memory.passage,
            contentHash: targetSeat.version.contentHash,
            hadReport:
              targetSeat.hasFullReport ||
              targetSeat.markdown.trim().length > 0 ||
              targetSeat.review !== undefined,
          };
        }
        if (patch.columnScrollTopBySeatId !== undefined || patch.passage !== undefined) {
          patchCouncilScopeMemory(scopeKey, patch);
        }
      }
      queuedJumpRef.current = null;
      retryPendingJumpRef.current = null;
      return true;
    };

    if (tryApply()) return;
    retryPendingJumpRef.current = tryApply;
    const observer = observeElementUntil(containerEl, tryApply);
    return () => {
      observer?.disconnect();
      if (retryPendingJumpRef.current === tryApply) {
        retryPendingJumpRef.current = null;
      }
    };
  }, [activeQueuedJump, isSeatHydrationPending, openSeats, scopeKey, viewMode]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores saved scroll offset or focused real heading once per mounted seat column unless superseded by an explicit jump
  useEffect(() => {
    if (viewMode !== "columns") return;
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

      const savedTop = scrollBySeatId?.[seatId];
      if (savedTop !== undefined) {
        const tryRestoreScroll = (): boolean => {
          if (queuedJumpRef.current?.seatId === seatId) return true;
          containerEl.scrollTop = savedTop;
          if (savedTop === 0 || containerEl.scrollTop > 0) {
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
        if (queuedJumpRef.current?.seatId === seatId) return true;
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
        if (!expected && !(isSeatHydrationPending(seat) && seat.entry.fullResult === null)) {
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
  }, [isSeatHydrationPending, openSeats, scopeKey, viewMode]);

  // Observatory and Matrix read every seat's report and structured result; raw columns hydrate only open columns.
  // Open columns and projected blockers queue first, followed by prior-round seats for R1->R2 deltas without starving current seats.
  const hydratedSeats = useMemo(() => {
    const currentQueue = !isAnalyticalView
      ? openSeats
      : (() => {
          const openSet = new Set(openSeats);
          const isProjectedBlocker = (seat: ResolvedCouncilSeat) =>
            seat.entry.structuredVerdict?.verdict === "block" ||
            (seat.entry.structuredVerdict?.blockersCount ?? 0) > 0;
          const focusedSubagentId = scopeMemory?.passage?.seatId ?? null;
          const remaining = seats.filter((seat) => !openSet.has(seat));
          const priority = remaining.filter(
            (seat) => seat.entry.subagentId === focusedSubagentId || isProjectedBlocker(seat),
          );
          const prioritySet = new Set(priority);
          const rest = remaining.filter((seat) => !prioritySet.has(seat));
          return [...openSeats, ...priority, ...rest];
        })();
    if (previousRoundSeats.length === 0) return currentQueue;
    const seen = new Set(currentQueue.map((seat) => reportVersionKey(seat.entry, seat.metaFp)));
    const priorTail = previousRoundSeats.filter(
      (seat) => !seen.has(reportVersionKey(seat.entry, seat.metaFp)),
    );
    return [...currentQueue, ...priorTail];
  }, [isAnalyticalView, openSeats, previousRoundSeats, scopeMemory?.passage?.seatId, seats]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- only a committed seat version may publish a late report to the shared cache
  useLayoutEffect(() => {
    const allLiveSeats = [...seats, ...previousRoundSeats];
    const keys = new Set(allLiveSeats.map((seat) => reportVersionKey(seat.entry, seat.metaFp)));
    for (const records of [
      completedHydrationIdsRef.current,
      emptyHydrationIdsRef.current,
      failedHydrationIdsRef.current,
    ]) {
      for (const key of records.keys()) if (!keys.has(key)) records.delete(key);
    }
    liveReportKeysRef.current = keys;
    latestSeatsRef.current = allLiveSeats;
    hydrationQueueRef.current = hydratedSeats;
  }, [seats, previousRoundSeats, hydratedSeats]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches omitted reports into the bounded cache and retries superseded or newly terminal seats
  useEffect(() => {
    const reconnected =
      connectionState === "connected" && prevConnectionStateRef.current !== "connected";
    prevConnectionStateRef.current = connectionState;
    if (reconnected) {
      failedHydrationIdsRef.current.clear();
    }

    const hydrate = ({ entry, status, metaFp }: ResolvedCouncilSeat) => {
      const itemId = entry.turnItemId;
      if (
        (entry.fullResult !== null && (entry.origin !== "app_owned" || !status.isTerminal)) ||
        itemId === null
      ) {
        return;
      }
      // Reuse unchanged cached reports with zero extra RPC calls.
      if (readCachedCouncilReport(threadId, entry.subagentId, itemId, metaFp) !== null) {
        return;
      }
      const hydrationKey = reportVersionKey(entry, metaFp);
      if (
        inFlightHydrationIdsRef.current.has(hydrationKey) ||
        completedHydrationIdsRef.current.has(hydrationKey) ||
        failedHydrationIdsRef.current.has(hydrationKey)
      ) {
        return;
      }
      const wasTerminal = emptyHydrationIdsRef.current.get(hydrationKey);
      if (wasTerminal !== undefined && (wasTerminal || !status.isTerminal)) {
        return;
      }
      if (inFlightHydrationIdsRef.current.size >= MAX_REPORT_HYDRATIONS_IN_FLIGHT) return;

      const request = Symbol();
      const cacheGenAtStart = getCouncilCacheGeneration();
      inFlightHydrationIdsRef.current.set(hydrationKey, request);
      const isCurrent = () => {
        if (inFlightHydrationIdsRef.current.get(hydrationKey) !== request) return false;
        inFlightHydrationIdsRef.current.delete(hydrationKey);
        return (
          mountedRef.current &&
          getCouncilCacheGeneration() === cacheGenAtStart &&
          liveReportKeysRef.current.has(hydrationKey)
        );
      };
      void getTurnItem(threadId, itemId)
        .then(
          (res) => {
            if (!isCurrent()) return;
            const item = res.item?.type === "subagent" ? res.item : null;
            const resultText = !item?.resultOmitted && item?.result?.trim() ? item.result : null;
            const review = readCouncilReview(
              item?.structuredVerdict ?? entry.structuredVerdict,
              res.structuredResult,
            );
            const hasStructured = res.structuredResult?.status === "accepted";
            if (resultText === null && review === undefined && !hasStructured) {
              emptyHydrationIdsRef.current.set(hydrationKey, status.isTerminal);
              if (!status.isTerminal) {
                const terminalSeat = latestSeatsRef.current.find(
                  (seat) => seat.entry.turnItemId === itemId && seat.status.isTerminal,
                );
                if (terminalSeat) hydrate(terminalSeat);
              }
              if (queuedJumpRef.current?.seatId === entry.subagentId) {
                retryPendingJumpRef.current?.();
              }
              return;
            }
            if (
              review !== undefined ||
              hasStructured ||
              status.isTerminal ||
              entry.origin !== "app_owned"
            ) {
              completedHydrationIdsRef.current.add(hydrationKey);
            } else {
              emptyHydrationIdsRef.current.set(hydrationKey, false);
            }
            const cached = writeCachedCouncilReport(
              threadId,
              entry.subagentId,
              {
                turnItemId: itemId,
                metaFp,
                text: resultText,
                review,
                structuredResult: res.structuredResult ?? null,
              },
              cacheGenAtStart,
            );
            const contentHash =
              cached?.contentHash ??
              computeReportContentHash(resultText, review, res.structuredResult ?? null);
            const liveKeys = liveReportKeysRef.current;
            setHydratedReports((prev) => ({
              ...Object.fromEntries(Object.entries(prev).filter(([key]) => liveKeys.has(key))),
              [hydrationKey]: {
                text: resultText,
                review,
                structuredResult: res.structuredResult ?? null,
                contentHash,
              },
            }));
          },
          () => {
            if (isCurrent()) {
              failedHydrationIdsRef.current.add(hydrationKey);
              if (queuedJumpRef.current?.seatId === entry.subagentId) {
                retryPendingJumpRef.current?.();
              }
            }
          },
        )
        .then(() => {
          // Each settled slot pulls the next queued seat; a thread switch or auth reset already cleared the queue.
          if (mountedRef.current && getCouncilCacheGeneration() === cacheGenAtStart) {
            drain();
          }
        });
    };
    const drain = (queue = hydrationQueueRef.current) => {
      for (const seat of queue) hydrate(seat);
    };
    drain(hydratedSeats);
  }, [connectionState, getTurnItem, hydratedSeats, threadId]);

  const sectionSyncPills = useMemo(() => buildSectionSyncPills(openSeats), [openSeats]);

  const workingSetCollisions = useMemo(() => {
    const visibleAgents = (isAnalyticalView ? seats : openSeats).map((seat) => seat.entry);
    const collisionsByAgent = detectWorkingSetCollisions(visibleAgents, {
      includeCompleted: true,
    });
    if (collisionsByAgent.size === 0) return [];
    const titlesByPath = new Map<string, string[]>();
    for (const agent of visibleAgents) {
      const agentCollisions = collisionsByAgent.get(agent.key);
      if (!agentCollisions) continue;
      for (const collision of agentCollisions) {
        const existing = titlesByPath.get(collision.path);
        if (existing === undefined) {
          titlesByPath.set(collision.path, [agent.title]);
        } else {
          existing.push(agent.title);
        }
      }
    }
    return [...titlesByPath.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([path, seatTitles]) => ({ path, seatTitles }));
  }, [isAnalyticalView, openSeats, seats]);

  const hasAnyReviewSignals = useMemo(
    () =>
      seats.some(
        (seat) =>
          seat.verdict.kind !== "neutral" ||
          seat.verdict.blockersCount + seat.verdict.majorsCount + seat.verdict.minorsCount > 0,
      ),
    [seats],
  );

  // Detect missing or superseded passage report in Raw Columns mode.
  const rawColumnChangeNotices = useMemo<ReadonlyArray<CouncilReportChangeNotice>>(() => {
    const savedPassage = scopeMemory?.passage ?? null;
    if (savedPassage === null) return [];
    const seat = seats.find((candidate) => candidate.entry.subagentId === savedPassage.seatId);
    if (
      seat === undefined ||
      (savedPassage.hadReport &&
        !seat.status.isActive &&
        !seat.hasFullReport &&
        seat.markdown.trim().length === 0 &&
        seat.review === undefined)
    ) {
      return [
        {
          kind: "missing",
          seatId: savedPassage.seatId,
          seatIndex: savedPassage.seatIndex,
          seatTitle: savedPassage.seatTitle,
        },
      ];
    }
    if (isSeatResultSuperseded(savedPassage, seat.version)) {
      return [
        {
          kind: "changed",
          seatId: savedPassage.seatId,
          seatIndex: seat.seatIndex,
          seatTitle: seat.entry.title,
        },
      ];
    }
    return [];
  }, [scopeMemory?.passage, seats]);

  const recordRawPassage = useCallback(
    (seat: ResolvedCouncilSeat, heading?: MarkdownHeadingAnchor) => {
      const passage: SavedCouncilPassage = {
        seatId: seat.entry.subagentId,
        seatIndex: seat.seatIndex,
        seatTitle: seat.entry.title,
        metaFp: seat.version.metaFp,
        contentHash: seat.version.contentHash,
        hadReport:
          seat.hasFullReport || seat.markdown.trim().length > 0 || seat.review !== undefined,
        ...(heading ? { headingId: heading.id, headingKey: heading.normalizedKey } : {}),
      };
      patchCouncilScopeMemory(scopeKey, { passage });
    },
    [scopeKey],
  );

  const commitOpenColumns = useCallback(
    (nextKeys: ReadonlyArray<string>, notice: ColumnLimitNotice | null) => {
      const seatByKey = new Map(seats.map((seat) => [seat.entry.key, seat.entry.subagentId]));
      const seatIds = nextKeys.map((key) => seatByKey.get(key) ?? key);
      patchCouncilScopeMemory(scopeKey, { openColumnSeatIds: seatIds });
      setColumnNotice(notice);
    },
    [scopeKey, seats],
  );

  const freezeOpenColumnsPatch = useCallback(
    () =>
      !hasRetainedOpenColumns && openSeats.length > 0
        ? { openColumnSeatIds: openSeats.map((seat) => seat.entry.subagentId) }
        : {},
    [hasRetainedOpenColumns, openSeats],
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

  const handleToggleSeat = (seatKey: string) => {
    const base = effectiveOpenKeys;

    if (maxColumns === 1) {
      commitOpenColumns([seatKey], null);
      return;
    }

    if (base.includes(seatKey)) {
      if (base.length <= 1) return;
      const closingSeat = seats.find((seat) => seat.entry.key === seatKey);
      if (closingSeat && queuedJumpRef.current?.seatId === closingSeat.entry.subagentId) {
        queuedJumpRef.current = null;
        setQueuedJump(null);
      }
      commitOpenColumns(
        base.filter((key) => key !== seatKey),
        null,
      );
      return;
    }
    if (base.length >= maxColumns) {
      const displacedKey = base[0];
      const displacedSeat = seats.find((seat) => seat.entry.key === displacedKey);
      commitOpenColumns([...base.slice(1), seatKey], {
        maxColumns,
        totalSeats: seats.length,
        displacedTitle: displacedSeat?.entry.title ?? null,
      });
      return;
    }
    commitOpenColumns([...base, seatKey], null);
  };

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

  const activeSyncHeadingKey = scopeMemory?.activeSyncHeadingKey ?? null;
  const focusedHeadingBySeatId = scopeMemory?.focusedHeadingBySeatId ?? {};

  const handleSyncAllToSection = useCallback(
    (targetKey: string) => {
      queuedJumpRef.current = null;
      setQueuedJump(null);
      const prevScrolls = readCouncilScopeMemory(scopeKey)?.columnScrollTopBySeatId;
      let nextScrolls: Record<string, number> | null = null;
      for (const seat of openSeats) {
        const matchedKey = findMatchingHeadingKey(seat.headings, targetKey) ?? targetKey;
        if (scrollSeatColumnToHeading(seat.entry.key, matchedKey)) {
          const containerEl = columnScrollRefs.current.get(seat.entry.key);
          if (containerEl) {
            nextScrolls ??= { ...prevScrolls };
            nextScrolls[seat.entry.subagentId] = containerEl.scrollTop;
          }
        }
      }
      patchCouncilScopeMemory(scopeKey, {
        ...freezeOpenColumnsPatch(),
        activeSyncHeadingKey: targetKey,
        ...(nextScrolls ? { columnScrollTopBySeatId: nextScrolls } : {}),
      });
    },
    [freezeOpenColumnsPatch, openSeats, scopeKey, scrollSeatColumnToHeading],
  );

  const matrixSeats = useMemo<ReadonlyArray<CouncilMatrixInput>>(
    () =>
      seats.map((seat) => ({
        agent: seat.entry,
        reportMarkdown: seat.markdown,
        structuredResult: seat.structuredResult,
        isLoading: seat.status.isActive && seat.markdown.trim().length === 0,
        needsOperatorAttention: seat.status.needsOperatorAttention,
        statusCode: seat.status.code,
      })),
    [seats],
  );

  const currentMatrix = useMemo(
    () => buildCouncilMatrix(matrixSeats, { unresolvedSeatCount: unresolvedSeatKeys.length }),
    [matrixSeats, unresolvedSeatKeys.length],
  );

  const handleColumnOutlineClick = (seat: ResolvedCouncilSeat, heading: MarkdownHeadingAnchor) => {
    const matchedTopicKey = resolveTopicKeyForColumnHeading(
      currentMatrix,
      seat.entry.key,
      heading.normalizedKey,
    );
    patchCouncilScopeMemory(scopeKey, {
      ...freezeOpenColumnsPatch(),
      seatKey: seat.entry.key,
      ...(matchedTopicKey !== null ? { topicKey: matchedTopicKey } : {}),
      focusedHeadingBySeatId: {
        ...focusedHeadingBySeatId,
        [seat.entry.subagentId]: { id: heading.id, normalizedKey: heading.normalizedKey },
      },
    });
    if (matchedTopicKey !== null) {
      setCouncilTopicKeyForThread(threadId, matchedTopicKey);
    }
    recordRawPassage(seat, heading);
    if (scrollSeatColumnToHeading(seat.entry.key, heading.normalizedKey, heading.id)) {
      if (queuedJumpRef.current?.seatId === seat.entry.subagentId) {
        queuedJumpRef.current = null;
        setQueuedJump(null);
      }
      const containerEl = columnScrollRefs.current.get(seat.entry.key);
      if (containerEl) {
        recordColumnScrollTop(seat.entry.subagentId, containerEl.scrollTop);
      }
    } else {
      queueColumnJump({
        seatId: seat.entry.subagentId,
        kind: "heading",
        targetKey: heading.normalizedKey,
        targetHeadingId: heading.id,
      });
    }
  };

  const rawBlockers = useMemo<ReadonlyArray<CouncilBlockerJumpItem>>(() => {
    const focusedSeatId = scopeMemory?.passage?.seatId ?? null;
    const items: CouncilBlockerJumpItem[] = [];
    for (const seat of seats) {
      if (resolveSeatVisualState(seat) !== "blocking") continue;
      const firstBlockerFinding =
        seat.review?.findings?.find((finding) => finding.priority === "blocker")?.issue ??
        seat.review?.summary ??
        seat.verdict.label;
      items.push({
        seatKey: seat.entry.key,
        taskId: seat.entry.subagentId,
        seatIndex: seat.seatIndex,
        seatTitle: seat.entry.title,
        findingLabel: firstBlockerFinding,
        selected: seat.entry.subagentId === focusedSeatId,
      });
    }
    return items;
  }, [scopeMemory?.passage?.seatId, seats]);

  const rawOverviewMarks = useMemo<ReadonlyArray<CouncilOverviewMarkSeat>>(() => {
    const focusedSeatId = scopeMemory?.passage?.seatId ?? null;
    return seats.map((seat) => ({
      key: seat.entry.key,
      seatIndex: seat.seatIndex,
      title: seat.entry.title,
      kind: resolveSeatVisualState(seat),
      selected: seat.entry.subagentId === focusedSeatId,
    }));
  }, [scopeMemory?.passage?.seatId, seats]);

  const rawActiveBlockerIndex = rawBlockers.findIndex((blocker) => blocker.selected);

  const handleJumpToRawBlocker = (seatKey: string) => {
    const target = seats.find((seat) => seat.entry.key === seatKey);
    if (!target) return;
    if (!openKeySet.has(seatKey)) {
      if (maxColumns === 1) {
        commitOpenColumns([seatKey], null);
      } else if (effectiveOpenKeys.length >= maxColumns) {
        const displaced = seats.find((seat) => seat.entry.key === effectiveOpenKeys[0]);
        commitOpenColumns([...effectiveOpenKeys.slice(1), seatKey], {
          maxColumns,
          totalSeats: seats.length,
          displacedTitle: displaced?.entry.title ?? null,
        });
      } else {
        commitOpenColumns([...effectiveOpenKeys, seatKey], null);
      }
    } else if (!hasRetainedOpenColumns && openSeats.length > 0) {
      commitOpenColumns(effectiveOpenKeys, columnNotice);
    }
    const blockerTarget =
      selectCouncilBlockerTargets(currentMatrix).find((item) => item.seatKey === seatKey) ?? null;
    const matchedTopicKey =
      blockerTarget?.topicKey ??
      resolveTopicKeyForColumnHeading(currentMatrix, seatKey, "blockers");
    patchCouncilScopeMemory(scopeKey, {
      seatKey: target.entry.key,
      ...(matchedTopicKey !== null ? { topicKey: matchedTopicKey } : {}),
    });
    if (matchedTopicKey !== null) {
      setCouncilTopicKeyForThread(threadId, matchedTopicKey);
    }
    recordRawPassage(target);
    queueColumnJump({
      seatId: target.entry.subagentId,
      kind: "blocker",
      targetKey: "blockers",
    });
  };

  const handleNextRawBlocker = () => {
    if (rawBlockers.length === 0) return;
    const nextIdx =
      rawActiveBlockerIndex < 0 ? 0 : (rawActiveBlockerIndex + 1) % rawBlockers.length;
    handleJumpToRawBlocker(rawBlockers[nextIdx]!.seatKey);
  };

  const handleDismissRawNotices = () => {
    const savedPassage = scopeMemory?.passage ?? null;
    if (!savedPassage) return;
    const seat = seats.find((candidate) => candidate.entry.subagentId === savedPassage.seatId);
    if (seat) {
      recordRawPassage(seat);
    } else {
      patchCouncilScopeMemory(scopeKey, { passage: null });
    }
  };

  const handleInspectSeat = (entry: FleetAgentEntry) => {
    const seat = seats.find((candidate) => candidate.entry.subagentId === entry.subagentId);
    if (seat) {
      recordRawPassage(seat);
    }
    inspectSubagent({
      key: entry.key,
      owningThreadId: entry.owningThreadId,
      subagentId: entry.subagentId,
      childThreadId: entry.childThreadId,
      origin: entry.origin,
    });
    setCompareOpen(false);
  };

  const handleCopyDigest = () => {
    const digest = buildCouncilCompareDigest(seats, unresolvedSeatKeys);
    if (!digest) return;
    copy(digest);
  };

  const waveRoundByWaveId = useMemo(() => {
    const map = new Map<string, number>();
    chronologicalWaves.forEach((wave, index) => {
      map.set(wave.waveId, index + 1);
    });
    return map;
  }, [chronologicalWaves]);

  const isMixedWave = compareScope?.kind === "mixed";

  const followUpWave = useMemo(() => {
    if (activeWaveId === null || chronologicalWaves.length < 2) return null;
    const latestWave = chronologicalWaves[chronologicalWaves.length - 1];
    if (!latestWave || latestWave.waveId === activeWaveId || latestWave.agents.length >= 2) {
      return null;
    }
    return {
      waveId: latestWave.waveId,
      roundNumber: chronologicalWaves.length,
      seatCount: latestWave.agents.length,
    };
  }, [activeWaveId, chronologicalWaves]);

  const councilRoundTabs = useMemo<ReadonlyArray<CouncilRoundTabItem>>(
    () =>
      chronologicalWaves.length < 2
        ? []
        : chronologicalWaves.map((wave, index) => ({
            waveId: wave.waveId,
            roundNumber: index + 1,
            label: formatWaveLabel(wave),
            seatCount: wave.agents.length,
            active: wave.waveId === activeWaveId,
          })),
    [activeWaveId, chronologicalWaves],
  );

  const previousRoundMatrix = useMemo(() => {
    if (previousRoundSeats.length === 0) return null;
    const prevInputs: CouncilMatrixInput[] = previousRoundSeats.map((seat) => ({
      agent: seat.entry,
      reportMarkdown: seat.markdown,
      structuredResult: seat.structuredResult,
      isLoading: seat.status.isActive && seat.markdown.trim().length === 0,
      needsOperatorAttention: seat.status.needsOperatorAttention,
      statusCode: seat.status.code,
    }));
    return buildCouncilMatrix(prevInputs);
  }, [previousRoundSeats]);

  const roundDelta = useMemo(
    () =>
      previousRoundMatrix === null
        ? null
        : computeCouncilRoundDelta(previousRoundMatrix, currentMatrix),
    [currentMatrix, previousRoundMatrix],
  );

  const resolveHeadingTargetForTopic = useCallback(
    (topicKey: string | null, seatKey: string | null): string | null => {
      if (topicKey === null || topicKey === "bucket:summary") return null;
      const row = currentMatrix.rows.find((candidate) => candidate.topicKey === topicKey);
      if (row && seatKey !== null) {
        const cellHeadingKey = row.cellsBySeatKey[seatKey]?.sourceHeadingKey ?? null;
        if (cellHeadingKey !== null && cellHeadingKey.length > 0) {
          return cellHeadingKey;
        }
      }
      if (topicKey === "bucket:blockers") return "blockers";
      if (topicKey === "bucket:majors") return "majors";
      if (topicKey === "bucket:minor-risks") return "minors";
      if (row) return row.topicLabel;
      return topicKey.replace(/^(?:file:|topic:)/u, "");
    },
    [currentMatrix.rows],
  );

  const openColumnsForTopicJump = useCallback(
    (targetSeatKey: string | null, topicKey: string | null, recordFocus: boolean) => {
      const target =
        (targetSeatKey === null
          ? undefined
          : seats.find((candidate) => candidate.entry.key === targetSeatKey)) ??
        openSeats[0] ??
        seats[0];
      const headingTarget = resolveHeadingTargetForTopic(
        topicKey,
        target?.entry.key ?? targetSeatKey,
      );
      if (target) {
        if (!openKeySet.has(target.entry.key)) {
          if (maxColumns === 1) {
            commitOpenColumns([target.entry.key], null);
          } else if (effectiveOpenKeys.length >= maxColumns) {
            const displaced = seats.find((seat) => seat.entry.key === effectiveOpenKeys[0]);
            commitOpenColumns([...effectiveOpenKeys.slice(1), target.entry.key], {
              maxColumns,
              totalSeats: seats.length,
              displacedTitle: displaced?.entry.title ?? null,
            });
          } else {
            commitOpenColumns([...effectiveOpenKeys, target.entry.key], null);
          }
        }
        if (recordFocus) {
          recordRawPassage(target);
        }
      }
      patchCouncilScopeMemory(scopeKey, {
        viewMode: "columns",
        ...(topicKey !== null ? { topicKey } : {}),
        ...(target ? { seatKey: target.entry.key } : {}),
      });
      if (target && headingTarget !== null) {
        queueColumnJump({
          seatId: target.entry.subagentId,
          kind: "heading",
          targetKey: headingTarget,
        });
      }
    },
    [
      commitOpenColumns,
      effectiveOpenKeys,
      maxColumns,
      openKeySet,
      openSeats,
      queueColumnJump,
      recordRawPassage,
      resolveHeadingTargetForTopic,
      scopeKey,
      seats,
    ],
  );

  const handleSetViewMode = useCallback(
    (nextMode: CouncilViewMode) => {
      if (nextMode === "columns" && viewMode !== "columns") {
        const memory = readCouncilScopeMemory(scopeKey);
        const savedTopic = memory?.topicKey ?? null;
        const savedSeat = memory?.seatKey ?? null;
        if (savedTopic !== null || savedSeat !== null) {
          openColumnsForTopicJump(savedSeat, savedTopic, false);
          return;
        }
      }
      patchCouncilScopeMemory(scopeKey, { viewMode: nextMode });
      if (nextMode !== "columns") {
        queuedJumpRef.current = null;
        setQueuedJump(null);
      }
    },
    [openColumnsForTopicJump, scopeKey, viewMode],
  );

  const handleOpenRawReport = useCallback(
    (seat: CouncilMatrixSeat, topicKey: string) => {
      openColumnsForTopicJump(seat.key, topicKey, true);
    },
    [openColumnsForTopicJump],
  );

  const handleCompareTopicInRaw = useCallback(
    (topicKey: string, seatKeys: ReadonlyArray<string>) => {
      const validKeys = seatKeys
        .filter((key) => seats.some((candidate) => candidate.entry.key === key))
        .slice(0, maxColumns);
      if (validKeys.length === 0) return;
      commitOpenColumns(validKeys, null);
      const primaryKey = validKeys[0]!;
      const primarySeat = seats.find((candidate) => candidate.entry.key === primaryKey);
      const headingTarget = resolveHeadingTargetForTopic(topicKey, primaryKey);
      if (primarySeat) {
        recordRawPassage(primarySeat);
      }
      patchCouncilScopeMemory(scopeKey, {
        viewMode: "columns",
        topicKey,
        seatKey: primaryKey,
      });
      if (primarySeat && headingTarget !== null) {
        queueColumnJump({
          seatId: primarySeat.entry.subagentId,
          kind: "heading",
          targetKey: headingTarget,
        });
      }
    },
    [
      commitOpenColumns,
      maxColumns,
      queueColumnJump,
      recordRawPassage,
      resolveHeadingTargetForTopic,
      scopeKey,
      seats,
    ],
  );

  const handleSelectAllWaves = useCallback(() => {
    if (allAgents.length === 0) return;
    const allKeys = allAgents.map((agent) => agent.key);
    const targetScope = resolveCouncilScopeKey({
      threadId,
      candidateEntries: allAgents,
      allAgents,
    });
    if (targetScope && readCouncilScopeMemory(targetScope.key)?.viewMode === undefined) {
      patchCouncilScopeMemory(targetScope.key, { viewMode });
    }
    openCompareWithKeys(threadId, allKeys);
  }, [allAgents, openCompareWithKeys, threadId, viewMode]);

  const handleMergeFollowUpWave = useCallback(
    (waveId: string) => {
      const extraWave = chronologicalWaves.find((wave) => wave.waveId === waveId);
      if (!extraWave) return;
      const mergedKeys = [
        ...new Set([
          ...candidateEntries.map((entry) => entry.key),
          ...extraWave.agents.map((agent) => agent.key),
        ]),
      ];
      const mergedEntries = allAgents.filter((agent) => mergedKeys.includes(agent.key));
      const targetScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: mergedEntries,
        allAgents,
      });
      if (targetScope && readCouncilScopeMemory(targetScope.key)?.viewMode === undefined) {
        patchCouncilScopeMemory(targetScope.key, { viewMode });
      }
      openCompareWithKeys(threadId, mergedKeys);
    },
    [allAgents, candidateEntries, chronologicalWaves, openCompareWithKeys, threadId, viewMode],
  );

  const handleSelectRound = useCallback(
    (waveId: string) => {
      const targetWave = chronologicalWaves.find((wave) => wave.waveId === waveId);
      if (!targetWave || targetWave.agents.length === 0) return;
      const targetScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: targetWave.agents,
        allAgents,
        originalWaveId: targetWave.waveId,
      });
      if (targetScope && readCouncilScopeMemory(targetScope.key)?.viewMode === undefined) {
        patchCouncilScopeMemory(targetScope.key, { viewMode });
      }
      setSelectedWaveIdForThread(threadId, targetWave.waveId);
      openCompareWithKeys(
        threadId,
        targetWave.agents.map((agent) => agent.key),
      );
    },
    [
      allAgents,
      chronologicalWaves,
      openCompareWithKeys,
      setSelectedWaveIdForThread,
      threadId,
      viewMode,
    ],
  );

  const handleSelectResolvedTopic = useCallback(
    (topicKey: string) => {
      if (previousRoundWave === null) return;
      const prevScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: previousRoundWave.agents,
        allAgents,
        originalWaveId: previousRoundWave.waveId,
      });
      if (prevScope) {
        patchCouncilScopeMemory(prevScope.key, { topicKey, viewMode });
      }
      handleSelectRound(previousRoundWave.waveId);
    },
    [allAgents, handleSelectRound, previousRoundWave, threadId, viewMode],
  );

  const shouldShowNavToggle = showNavToggle ?? (onOpenNav !== undefined || isHalfTileViewport);
  const handleOpenNav = onOpenNav ?? (() => setNavOverlayOpen(true));
  const visibleCount = openSeats.length;
  const roundSeatCount = seats.length + unresolvedSeatKeys.length;
  const roundSeatLabel =
    roundSeatCount === 1
      ? t("{count} seat", { count: roundSeatCount })
      : t("{count} seats", { count: roundSeatCount });
  const columnLimitNoticeText =
    columnNotice === null
      ? null
      : columnNotice.displacedTitle !== null
        ? t("Showing {max} of {total}: replaced oldest column ({title})", {
            max: columnNotice.maxColumns,
            total: columnNotice.totalSeats,
            title: columnNotice.displacedTitle,
          })
        : t("Showing {max} of {total}: replaced oldest column", {
            max: columnNotice.maxColumns,
            total: columnNotice.totalSeats,
          });

  const columnGridClass =
    visibleCount <= 1 ? "grid-cols-1" : visibleCount === 2 ? "grid-cols-2" : "grid-cols-3";

  const rawFailedCount = seats.filter((seat) => resolveSeatVisualState(seat) === "failed").length;
  const rawApprovalCount = seats.filter(
    (seat) => resolveSeatVisualState(seat) === "approval",
  ).length;

  return (
    <section
      ref={sectionRef}
      aria-label={t("Council Compare")}
      data-compare-max-columns={String(maxColumns)}
      data-council-scope-key={scopeKey ?? undefined}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-rail)]"
    >
      <header className="shrink-0 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-canvas)]">
        <div
          className={`flex h-[var(--topbar-height)] items-center justify-between gap-2 px-3.5 ${
            isAnalyticalView ? "" : "border-b border-[var(--hairline-subtle)]/60"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            {shouldShowNavToggle ? (
              <button
                type="button"
                aria-label={t("Open navigation rail ({keys})", { keys: SHORTCUT.search })}
                onClick={handleOpenNav}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                {isSidebarCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" />
                ) : (
                  <PanelLeft className="h-4 w-4" />
                )}
              </button>
            ) : null}
            <Columns2 className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
            <h2 className="shrink-0 text-sm font-medium text-[var(--ink-primary)]">
              {t("Council Compare")}
            </h2>
            {compareScope !== null ? (
              <span
                data-compare-scope={compareScope.kind}
                className="shrink-0 rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] px-1.5 font-mono text-2xs text-[var(--ink-secondary)]"
              >
                {compareScope.label}
                {unresolvedSeatKeys.length > 0
                  ? t(" · {count} missing", { count: unresolvedSeatKeys.length })
                  : ""}
              </span>
            ) : null}
            {isAnalyticalView && seats.length > 0 ? (
              <CouncilHeroHeader
                inline={true}
                roundSummary={currentMatrix.roundSummary}
                activeBlockerIndex={rawActiveBlockerIndex}
                totalBlockerTargets={0}
              />
            ) : null}
            {isAnalyticalView ? null : (
              <span className="tabular-nums truncate font-mono text-2xs text-[var(--ink-muted)]">
                {hasSplitVerdicts(seats) ? (
                  <span className="text-[var(--status-needs-you)]">{t("Split verdicts")} · </span>
                ) : null}
                {t("Showing {visible} of {total}", { visible: visibleCount, total: seats.length })}
                {seats.length > maxColumns ? t(" · max {max}", { max: maxColumns }) : ""}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <div
              role="group"
              aria-label={t("Council view mode")}
              className="mr-1 inline-flex items-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-0.5"
            >
              <button
                type="button"
                aria-pressed={viewMode === "observatory"}
                onClick={() => handleSetViewMode("observatory")}
                className={`h-6 cursor-pointer rounded-[var(--radius-chip)] px-2 font-mono text-2xs font-medium ${
                  viewMode === "observatory"
                    ? "bg-[var(--syn-cyan-surface)] text-[var(--syn-cyan)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {t("Observatory")}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === "matrix"}
                onClick={() => handleSetViewMode("matrix")}
                className={`h-6 cursor-pointer rounded-[var(--radius-chip)] px-2 font-mono text-2xs font-medium ${
                  viewMode === "matrix"
                    ? "bg-[var(--syn-cyan-surface)] text-[var(--syn-cyan)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {t("Matrix")}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === "columns"}
                onClick={() => handleSetViewMode("columns")}
                className={`h-6 cursor-pointer rounded-[var(--radius-chip)] px-2 font-mono text-2xs font-medium ${
                  viewMode === "columns"
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {t("Raw Columns")}
              </button>
            </div>
            <button
              type="button"
              disabled={roundSeatCount === 0}
              onClick={handleCopyDigest}
              title={t("Copy digest")}
              aria-label={
                roundSeatCount === 1
                  ? t("Copy digest for all {count} seat in this round", { count: roundSeatCount })
                  : t("Copy digest for all {count} seats in this round", { count: roundSeatCount })
              }
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              {copiedDigest ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span className={containerWidth < 670 ? "sr-only" : undefined}>
                {copiedDigest ? t("Copied") : t("Copy Digest ({seats})", { seats: roundSeatLabel })}
              </span>
            </button>

            <button
              type="button"
              aria-label={t("Close Council Compare (Esc)")}
              onClick={() => setCompareOpen(false)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {isAnalyticalView ? null : (
          <div className="space-y-1.5 px-3.5 py-2">
            {seats.length > 0 ? (
              <CouncilHeroHeader
                threadTitle={threadTitle}
                roundSummary={currentMatrix.roundSummary}
                activeBlockerIndex={rawActiveBlockerIndex}
                totalBlockerTargets={rawBlockers.length}
                onNextBlocker={handleNextRawBlocker}
              />
            ) : null}

            {councilRoundTabs.length >= 2 ? (
              <CouncilRoundProgressionBar
                rounds={councilRoundTabs}
                roundDelta={roundDelta}
                previousRoundNumber={previousRoundNumber}
                onSelectRound={handleSelectRound}
                onSelectResolvedTopic={handleSelectResolvedTopic}
              />
            ) : null}

            <CouncilOverviewBar
              compact={true}
              marks={rawOverviewMarks}
              blockers={rawBlockers}
              failedCount={rawFailedCount}
              approvalCount={rawApprovalCount}
              activeBlockerIndex={rawActiveBlockerIndex}
              onNextBlocker={handleNextRawBlocker}
              onSelectBlocker={handleJumpToRawBlocker}
              showNextBlocker={false}
            />

            <CouncilChangeNotices
              notices={rawColumnChangeNotices}
              onDismiss={handleDismissRawNotices}
            />

            {/* Single-row horizontal-scroll Seat Strip */}
            <div
              aria-label={t("Verdict strip")}
              className="flex flex-nowrap items-stretch gap-1.5 overflow-x-auto overflow-y-hidden pb-0.5"
            >
              {seats.map((seat) => {
                const isOpen = openKeySet.has(seat.entry.key);
                const provider = resolveProviderIdentityKey(
                  seat.entry.providerDriver,
                  seat.entry.providerInstanceId,
                );
                const providerMeta = resolveProviderIdentityMeta(
                  seat.entry.providerDriver,
                  seat.entry.providerInstanceId,
                );
                const modelEffort = formatCompactModelEffort(
                  seat.entry.model,
                  seat.entry.effort,
                  true,
                );
                const badge = resolveSeatBadge(seat, t);
                const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);

                return (
                  <button
                    key={seat.entry.key}
                    type="button"
                    aria-pressed={isOpen}
                    data-verdict-seat-key={seat.entry.key}
                    data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
                    data-seat-state={resolveSeatVisualState(seat)}
                    onClick={() => handleToggleSeat(seat.entry.key)}
                    className={`flex max-w-[260px] shrink-0 cursor-pointer items-stretch gap-2 rounded-[var(--radius-card)] px-2 py-1.5 text-left ${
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
                          {isOpen ? (
                            <AgentPortrait
                              provider={provider}
                              model={seat.entry.model}
                              effort={seat.entry.effort}
                              threadId={seat.entry.childThreadId ?? seat.entry.owningThreadId}
                              nativeSessionId={seat.entry.nativeSessionId}
                              subagentId={seat.entry.subagentId}
                              mood={deriveAgentPortraitMood(seat.status, seat.entry.role)}
                              size={20}
                              fallbackIconSize={12}
                              framed={true}
                              dimmed={seat.status.isTerminal}
                              statusDotColorVar={seat.status.dotColorVar}
                              statusActive={
                                seat.status.isActive && !seat.status.needsOperatorAttention
                              }
                              statusRingClass={
                                isOpen
                                  ? "ring-[var(--surface-active)]"
                                  : "ring-[var(--surface-subtle)]"
                              }
                            />
                          ) : (
                            <span
                              data-seat-portrait-placeholder="true"
                              className="relative inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-hover)]"
                            >
                              <ProviderIcon provider={provider} size={12} colored />
                              <span
                                aria-hidden="true"
                                className="absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: seat.status.dotColorVar }}
                              />
                            </span>
                          )}
                          {seatBadge !== null ? (
                            <span
                              className="syn-council-seat-num"
                              data-seat-index-badge={String(seat.seatIndex)}
                            >
                              {seatBadge}
                            </span>
                          ) : null}
                          <span className="truncate text-xs font-medium text-[var(--ink-primary)]">
                            {seat.entry.title}
                          </span>
                        </span>
                        <span
                          aria-hidden="true"
                          className="inline-flex size-3.5 shrink-0 items-center justify-center"
                        >
                          {isOpen ? (
                            <Check className="h-3 w-3 text-[var(--accent-brand)]" />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--ink-faint)]" />
                          )}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {modelEffort ? (
                          <span className="max-w-[120px] truncate font-mono text-2xs text-[var(--ink-muted)]">
                            {modelEffort}
                          </span>
                        ) : null}
                        <span
                          data-seat-state={badge.glyph}
                          className={`inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] px-1.5 py-0.5 font-mono text-2xs font-medium ${badge.className}`}
                        >
                          {badge.glyph !== null ? <CouncilStateGlyph kind={badge.glyph} /> : null}
                          {badge.label}
                        </span>
                        {hasAnyReviewSignals ? (
                          <span
                            data-seat-severity-counts="true"
                            className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                          >
                            {t("B:{blockers} M:{majors} m:{minors}", {
                              blockers: seat.verdict.blockersCount,
                              majors: seat.verdict.majorsCount,
                              minors: seat.verdict.minorsCount,
                            })}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {columnLimitNoticeText !== null ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--surface-subtle)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)]"
              >
                <span className="min-w-0 truncate font-mono">{columnLimitNoticeText}</span>
                <button
                  type="button"
                  aria-label={t("Dismiss column limit notice")}
                  onClick={() => setColumnNotice(null)}
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ) : null}

            {/* Single-line horizontal-scroll Jump all bar with partial coverage counts */}
            {sectionSyncPills.length > 0 ? (
              <div
                aria-label={t("Heading section sync")}
                className="flex flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden border-t border-[var(--hairline-subtle)]/60 pt-1.5"
              >
                <span className="mr-1 inline-flex shrink-0 items-center gap-1 font-mono text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
                  <Link2 className="h-3 w-3" />
                  {t("Jump all:")}
                </span>
                {sectionSyncPills.map((pill) => {
                  const active = activeSyncHeadingKey === pill.key;
                  const partialLabel =
                    openSeats.length > 1 && pill.matchCount < openSeats.length
                      ? `${pill.label} (${pill.matchCount}/${openSeats.length})`
                      : pill.label;
                  return (
                    <button
                      key={pill.key}
                      type="button"
                      onClick={() => handleSyncAllToSection(pill.key)}
                      className={`shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs ${
                        active
                          ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {partialLabel}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {workingSetCollisions.length > 0 ? (
              <div
                data-compare-working-set-collisions="true"
                aria-label={t("Working-set overlaps")}
                className="flex flex-wrap items-center gap-1.5 border-t border-[var(--hairline-subtle)]/60 pt-1.5"
              >
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs font-medium text-[var(--status-needs-you)]">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>{t("Shared edits:")}</span>
                </span>
                {workingSetCollisions.map((collision) => (
                  <span
                    key={collision.path}
                    data-compare-collision-path={collision.path}
                    className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-needs-you)]"
                  >
                    <span className="truncate">
                      {collision.path} · {collision.seatTitles.join(", ")}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </header>

      {isAnalyticalView && seats.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <PanelErrorBoundary panelName={t("Council Verdict Matrix")} inline={true}>
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--ink-muted)]">
                  {t("Loading Verdict Matrix...")}
                </div>
              }
            >
              <CouncilVerdictMatrix
                threadId={threadId}
                threadTitle={threadTitle}
                seats={matrixSeats}
                viewMode={viewMode}
                precomputedMatrix={currentMatrix}
                scopeKey={scopeKey}
                hideHeroHeader={true}
                seatVersionsByKey={seatVersionsByKey}
                rounds={councilRoundTabs}
                waveRoundByWaveId={waveRoundByWaveId}
                isMixedWave={isMixedWave}
                allWavesSeatCount={allAgents.length}
                followUpWave={followUpWave}
                roundDelta={roundDelta}
                currentRoundNumber={currentRoundNumber}
                previousRoundNumber={previousRoundNumber}
                workingSetCollisions={workingSetCollisions}
                onSelectRound={handleSelectRound}
                onSelectAllWaves={handleSelectAllWaves}
                onMergeFollowUpWave={handleMergeFollowUpWave}
                onSelectResolvedTopic={handleSelectResolvedTopic}
                onInspectSeat={handleInspectSeat}
                onOpenRawReport={handleOpenRawReport}
                onCompareTopicInRaw={handleCompareTopicInRaw}
              />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      ) : openSeats.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ink-muted)]">
          {t("No seats available to compare on this thread yet.")}
        </div>
      ) : (
        <div className={`grid min-h-0 flex-1 gap-2.5 overflow-hidden p-3 ${columnGridClass}`}>
          {openSeats.map((seat) => {
            const provider = resolveProviderIdentityKey(
              seat.entry.providerDriver,
              seat.entry.providerInstanceId,
            );
            const modelEffort = formatCompactModelEffort(seat.entry.model, seat.entry.effort, true);
            const focusedLocalHeading = focusedHeadingBySeatId[seat.entry.subagentId] ?? null;
            const outlineOpen = openOutlineBySeatKey[seat.entry.key] === true;
            const badge = resolveSeatBadge(seat, t);
            const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
            const isPinned = pinnedSet.has(seat.entry.key);
            const totalTokens = resolveTotalTokens(seat.entry.tokenUsage);
            const workspace =
              seat.entry.workspace?.status === "ready" ? seat.entry.workspace : null;
            const diffStat = workspace === null ? null : parseWorkspaceDiffStat(workspace.diffStat);
            const effectiveCompletedAtMs =
              seat.entry.completedAtMs ??
              (seat.status.isTerminal && seat.entry.updatedAtMs > 0
                ? seat.entry.updatedAtMs
                : null);

            return (
              <article
                key={seat.entry.key}
                data-compare-column-key={seat.entry.key}
                data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
                className="flex min-h-0 flex-col overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]"
              >
                <div className="flex shrink-0 flex-col gap-1 border-b border-[var(--hairline-subtle)]/60 bg-[var(--surface-panel)]/50 px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <AgentPortrait
                      provider={provider}
                      model={seat.entry.model}
                      effort={seat.entry.effort}
                      threadId={seat.entry.childThreadId ?? seat.entry.owningThreadId}
                      nativeSessionId={seat.entry.nativeSessionId}
                      subagentId={seat.entry.subagentId}
                      mood={deriveAgentPortraitMood(seat.status, seat.entry.role)}
                      size={20}
                      fallbackIconSize={12}
                      framed={true}
                      dimmed={seat.status.isTerminal}
                      statusDotColorVar={seat.status.dotColorVar}
                      statusActive={seat.status.isActive && !seat.status.needsOperatorAttention}
                      statusRingClass="ring-[var(--surface-panel)]"
                    />
                    {seatBadge !== null ? (
                      <span
                        className="syn-council-seat-num"
                        data-seat-index-badge={String(seat.seatIndex)}
                      >
                        {seatBadge}
                      </span>
                    ) : null}
                    <h3 className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink-primary)]">
                      {seat.entry.title}
                    </h3>

                    <div className="flex shrink-0 items-center gap-0.5 text-[var(--ink-muted)]">
                      {seat.headings.length > 0 ? (
                        <button
                          type="button"
                          aria-expanded={outlineOpen}
                          aria-label={t("Outline ({count}) for {title}", {
                            count: seat.headings.length,
                            title: seat.entry.title,
                          })}
                          onClick={() =>
                            setOpenOutlineBySeatKey((prev) => ({
                              ...prev,
                              [seat.entry.key]: !outlineOpen,
                            }))
                          }
                          className={`${COLUMN_ICON_BUTTON_CLASS} ${
                            outlineOpen
                              ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                              : ""
                          }`}
                        >
                          <List className="h-3 w-3" />
                          <span className="sr-only">
                            {t("Outline ({count})", { count: seat.headings.length })}
                          </span>
                        </button>
                      ) : null}

                      <button
                        type="button"
                        data-seat-key={seat.entry.key}
                        data-council-focus={JSON.stringify(["inspect", seat.entry.subagentId])}
                        aria-label={t("Inspect {title}", { title: seat.entry.title })}
                        onClick={() => handleInspectSeat(seat.entry)}
                        className={COLUMN_ICON_BUTTON_CLASS}
                      >
                        <Eye className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        aria-pressed={isPinned}
                        aria-label={
                          isPinned
                            ? t("Unpin {title} from compare", { title: seat.entry.title })
                            : t("Pin {title} for compare", { title: seat.entry.title })
                        }
                        onClick={() => togglePinForCompare(threadId, seat.entry.key)}
                        className={`${COLUMN_ICON_BUTTON_CLASS} ${
                          isPinned ? "bg-[var(--surface-active)] text-[var(--ink-primary)]" : ""
                        }`}
                      >
                        <Pin className="h-3 w-3" />
                      </button>

                      {openSeats.length > 1 ? (
                        <button
                          type="button"
                          aria-label={t("Hide {title} column", { title: seat.entry.title })}
                          onClick={() => handleToggleSeat(seat.entry.key)}
                          className={COLUMN_ICON_BUTTON_CLASS}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex min-w-0 items-center gap-1.5 pl-[26px] font-mono text-2xs text-[var(--ink-muted)]">
                    <span
                      data-seat-state={badge.glyph}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] px-1.5 py-0.5 font-medium ${badge.className}`}
                    >
                      {badge.glyph !== null ? <CouncilStateGlyph kind={badge.glyph} /> : null}
                      {badge.label}
                    </span>
                    {seat.entry.pause?.reason === "execution_timeout" ? (
                      <span
                        data-compare-paused-reason="execution_timeout"
                        className="shrink-0 text-[var(--status-needs-you)]"
                      >
                        {formatPausedReason(seat.entry.pause, seat.entry.executionTimeoutMs)}
                      </span>
                    ) : null}
                    {modelEffort ? <span className="min-w-0 truncate">{modelEffort}</span> : null}
                    <ElapsedTimer
                      startedAtMs={seat.entry.startedAtMs}
                      completedAtMs={effectiveCompletedAtMs}
                      format={seat.status.isActive ? "detailed" : "compact"}
                      className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                    />
                    {totalTokens !== null ? (
                      <span className="tabular-nums shrink-0">
                        {t("{tokens} tok", { tokens: formatCompactTokens(totalTokens) })}
                      </span>
                    ) : null}
                    {workspace !== null && (diffStat !== null || workspace.commitCount > 0) ? (
                      <DiffTapeBar
                        stat={diffStat}
                        commitCount={workspace.commitCount}
                        dirtyFileCount={workspace.dirtyFileCount}
                        className="min-w-0 shrink-0"
                      />
                    ) : null}
                  </div>

                  {outlineOpen && seat.headings.length > 0 ? (
                    <div
                      data-compare-column-outline={seat.entry.key}
                      className="flex flex-wrap items-center gap-1 border-t border-[var(--hairline-subtle)]/60 pt-1.5"
                    >
                      {seat.headings.slice(0, 12).map((heading) => {
                        const isFocused = focusedLocalHeading?.id === heading.id;
                        return (
                          <button
                            key={heading.id}
                            type="button"
                            onClick={() => handleColumnOutlineClick(seat, heading)}
                            className={`cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs ${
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
                          className="ml-auto cursor-pointer rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                        >
                          {t("Sync all")}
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
                  onScroll={(event) => {
                    if (queuedJumpRef.current?.seatId === seat.entry.subagentId) {
                      queuedJumpRef.current = null;
                      setQueuedJump(null);
                    }
                    restoredScrollScopeByNodeRef.current.set(
                      event.currentTarget,
                      `${scopeKey ?? ""}:${seat.entry.subagentId}`,
                    );
                    const nextTop = event.currentTarget.scrollTop;
                    const prevScrolls = readCouncilScopeMemory(scopeKey)?.columnScrollTopBySeatId;
                    const freezePatch = freezeOpenColumnsPatch();
                    if (
                      prevScrolls?.[seat.entry.subagentId] === nextTop &&
                      freezePatch.openColumnSeatIds === undefined
                    ) {
                      return;
                    }
                    patchCouncilScopeMemory(scopeKey, {
                      ...freezePatch,
                      columnScrollTopBySeatId: {
                        ...prevScrolls,
                        [seat.entry.subagentId]: nextTop,
                      },
                    });
                  }}
                  className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-5 py-4"
                >
                  <ReviewDetails seat={seat} />
                  {seat.markdown.trim().length > 0 ? (
                    <MarkdownContent
                      markdown={seat.markdown}
                      projectRoot={projectRoot}
                      onOpenImage={onOpenImage}
                    />
                  ) : seat.status.isActive ? (
                    <p className="text-xs text-[var(--ink-muted)]">
                      {seat.status.detail ?? t("Running...")}
                    </p>
                  ) : seat.entry.pause !== null ? (
                    <p data-compare-paused="true" className="text-xs text-[var(--ink-secondary)]">
                      {seat.entry.pause.partialSummary ??
                        t("Paused · {reason}", {
                          reason: formatPausedReason(
                            seat.entry.pause,
                            seat.entry.executionTimeoutMs,
                          ),
                        })}
                    </p>
                  ) : seat.status.kind === "failed" ? (
                    <p className="text-xs text-[var(--status-failed)]">
                      {seat.status.detail ?? t("Failed.")}
                    </p>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

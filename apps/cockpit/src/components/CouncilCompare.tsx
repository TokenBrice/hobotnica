import { usePinnedSeatKeys } from "../state/usePinnedSeatKeys.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { formatWaveLabel } from "../state/fleetWaveLabel.ts";
import type {
  WireDelegatedStructuredResult,
  WireOrchestrationV2SubagentSummary,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  Check,
  Columns2,
  Copy,
  Eye,
  Link2,
  List,
  PanelLeft,
  PanelLeftOpen,
  Pin,
  RotateCw,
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
import { useShallow } from "zustand/react/shallow";

import "../styles/synaptic-council.css";
import { useT, type Translator } from "../i18n/index.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { useCopyFeedback } from "./useTimedFeedback.ts";

import {
  formatCompactTokens,
  type ForwardedShortcutEvent,
  type LightboxImage,
  hasBlockingModal,
  isEditableElement,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import { cancelActiveVoiceCapture } from "../state/voiceBridge.ts";
import { getCachedWordsMarkdown } from "../markdown/wordsBridge.ts";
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
  computeCouncilRoundDelta,
  createCouncilMatrixBuilder,
  selectCouncilBlockerTargets,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
} from "../state/councilMatrix.ts";
import { councilBucketForHeading } from "../state/councilReport.ts";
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
  CouncilDeltaPills,
  CouncilHeroHeader,
  CouncilOverlaps,
  CouncilOverviewBar,
  CouncilResolvedTopics,
  CouncilRoundPills,
  NextBlockerButton,
  type CouncilBlockerJumpItem,
  type CouncilOverviewMarkSeat,
  type CouncilRoundTabItem,
} from "./synaptic/CouncilHandoffParts.tsx";
import { CouncilStateGlyph, type CouncilVisualStateKind } from "./synaptic/SeatExceptionGlyph.tsx";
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

const VIEW_MODES: ReadonlyArray<CouncilViewMode> = ["observatory", "matrix", "columns"];
const COLUMN_SCROLL_SAVE_DELAY_MS = 160;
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
  /** The markdown is a report prefix cut for transport. */
  readonly isTruncated: boolean;
  readonly headings: ReadonlyArray<MarkdownHeadingAnchor>;
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly metaFp: string;
  readonly version: SeatResultVersion;
  /** Identifies the report still to fetch; null once it is here or was never omitted. */
  readonly fetchKey: string | null;
}

/** `empty` reports carry whether the run had finished, since a live run may still produce one. */
type HydrationOutcome = "failed" | "empty";

interface HydratedReport {
  readonly text: string | null;
  readonly textTruncated?: true;
  readonly review: CouncilDigestSeat["review"];
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly contentHash: string;
}

function lacksWholeReport(entry: FleetAgentEntry): boolean {
  return entry.fullResult === null || entry.fullResultTruncated === true;
}

/** Whether the entry omits or cuts its report. App-owned runs also refetch for their structured result. */
function omitsReport(entry: FleetAgentEntry, isTerminal: boolean): boolean {
  return (
    entry.turnItemId !== null &&
    (lacksWholeReport(entry) || (entry.origin === "app_owned" && isTerminal))
  );
}

function hasReadableEvidence(seat: ResolvedCouncilSeat): boolean {
  return seat.hasFullReport || seat.markdown.trim().length > 0 || seat.review !== undefined;
}

function isBlockingVerdict(verdict: { readonly kind: string; readonly blockersCount: number }) {
  return verdict.kind === "block" || verdict.blockersCount > 0;
}

function isProjectedBlocker({ entry: { structuredVerdict } }: ResolvedCouncilSeat): boolean {
  return structuredVerdict?.verdict === "block" || (structuredVerdict?.blockersCount ?? 0) > 0;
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
  if (isBlockingVerdict(seat.verdict)) return "blocking";
  if (!hasReadableEvidence(seat)) return "pending";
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
  return {
    label: formatCouncilVerdictLabel(seat.verdict.label, t),
    className: verdictBadgeClasses(seat.verdict.kind),
    glyph: isBlockingVerdict(seat.verdict)
      ? "blocking"
      : seat.verdict.kind === "approve"
        ? "completed"
        : null,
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
            : seat.isTruncated
              ? t("Preview only")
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

function selectDefaultOpenSeats(
  seats: ReadonlyArray<ResolvedCouncilSeat>,
  widthPx: number,
): ReadonlyArray<ResolvedCouncilSeat> {
  const maxCols = resolveMaxColumnsForWidth(widthPx);
  const defaultTarget = widthPx >= 1536 ? 3 : 2;
  const defaultCount = Math.min(defaultTarget, maxCols, seats.length);
  // Rank initially projected blockers first; seeded open IDs keep columns stable on later updates.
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
  readonly scopeKey: string | null;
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
  const bucket = councilBucketForHeading(headingKey);
  return matrix.rows.some((row) => row.topicKey === bucket) ? bucket : null;
}

function SeatPortrait({
  seat,
  ringClass,
}: {
  readonly seat: ResolvedCouncilSeat;
  readonly ringClass: string;
}) {
  const { entry, status } = seat;
  return (
    <AgentPortrait
      provider={resolveProviderIdentityKey(entry.providerDriver, entry.providerInstanceId)}
      model={entry.model}
      effort={entry.effort}
      threadId={entry.childThreadId ?? entry.owningThreadId}
      nativeSessionId={entry.nativeSessionId}
      subagentId={entry.subagentId}
      mood={deriveAgentPortraitMood(status, entry.role)}
      size={20}
      fallbackIconSize={12}
      framed={true}
      dimmed={status.isTerminal}
      statusDotColorVar={status.dotColorVar}
      statusActive={status.isActive && !status.needsOperatorAttention}
      statusRingClass={ringClass}
    />
  );
}

function SeatNumber({ seatIndex }: { readonly seatIndex: number | null }) {
  const t = useT("council");
  const badge = formatSeatIdentityBadge(seatIndex, t);
  return badge === null ? null : (
    <span className="syn-council-seat-num" data-seat-index-badge={String(seatIndex)}>
      {badge}
    </span>
  );
}

function SeatStateBadge({ seat }: { readonly seat: ResolvedCouncilSeat }) {
  const t = useT("council");
  const { label, className, glyph } = resolveSeatBadge(seat, t);
  return (
    <span
      data-seat-state={glyph}
      className={`inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] px-1.5 py-0.5 font-mono text-2xs font-medium ${className}`}
    >
      {glyph !== null ? <CouncilStateGlyph kind={glyph} /> : null}
      {label}
    </span>
  );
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

const metaFingerprints = new WeakMap<FleetAgentEntry, string>();

/** Hashes a seat's texts once per projected entry; unchanged entries keep their identity. */
function metaFingerprintOf(entry: FleetAgentEntry): string {
  let fingerprint = metaFingerprints.get(entry);
  if (fingerprint === undefined) {
    fingerprint = computeSeatMetaFingerprint(entry);
    metaFingerprints.set(entry, fingerprint);
  }
  return fingerprint;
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
  const connectionState = useCockpitStore((state) => state.connectionState);
  const subagentsCache = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId] ?? null,
  );
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === threadId ? state.activeThread.projection : null,
  );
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

  const [storedColumnNotice, setColumnNotice] = useState<ColumnLimitNotice | null>(null);
  const [hydratedReports, setHydratedReports] = useState<Readonly<Record<string, HydratedReport>>>(
    {},
  );
  const [hydrationOutcomes, setHydrationOutcomes] = useState<
    Readonly<Record<string, HydrationOutcome>>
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
  const drainHydrationRef = useRef<(() => void) | null>(null);
  const pendingScrollsRef = useRef<{
    readonly generation: number;
    readonly topBySeatId: Map<string, number>;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  const projectId = projection?.thread.projectId;
  const workspaceRoot = useCockpitStore((state) =>
    projectId === undefined ? null : (state.shell.projectsById[projectId]?.workspaceRoot ?? null),
  );
  const projectRoot = projection?.thread.worktreePath ?? workspaceRoot;

  // Selecting inside the store keeps other threads' telemetry and shell ticks from rendering Council.
  const allAgents = useCockpitStore((state) =>
    selectFleetAgentsForThread({
      threadId,
      telemetryByKey: state.subagentTelemetryByKey,
      summaries: subagentsCache?.entries ?? EMPTY_SUMMARIES,
      projection,
    }),
  );
  const childShells = useCockpitStore(
    useShallow((state) =>
      allAgents.map(({ childThreadId }) =>
        childThreadId === null ? null : (state.shell.threadsById[childThreadId] ?? null),
      ),
    ),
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
      const metaFp = metaFingerprintOf(entry);
      const status = describeAgentStatus(entry, childShells[allAgents.indexOf(entry)], fleetT);
      const reportKey = reportVersionKey(entry, metaFp);
      const hydrated =
        entry.turnItemId === null
          ? undefined
          : (readCachedCouncilReport(threadId, entry.subagentId, entry.turnItemId, metaFp) ??
            hydratedReports[reportKey]);
      const review = hydrated?.review ?? readCouncilReview(entry.structuredVerdict);
      const structuredResult = hydrated?.structuredResult ?? null;
      const fullReport = hydrated?.text ?? entry.fullResult;
      const isTruncated =
        (hydrated?.text == null ? entry.fullResultTruncated : hydrated.textTruncated) === true;
      const markdown = fullReport ?? review?.summary ?? entry.resultPreview ?? "";
      const contentHash =
        hydrated?.contentHash ??
        (fullReport !== null || review !== undefined
          ? computeReportContentHash(fullReport, review, structuredResult)
          : null);
      return {
        entry,
        seatIndex: resolveRecordedSeatIndex(entry),
        status,
        markdown,
        review,
        hasFullReport:
          (review !== undefined && review.findings !== null) ||
          (fullReport !== null && !isTruncated && fullReport.trim() !== review?.summary),
        isTruncated,
        verdict: review?.verdict ?? parseCouncilVerdict(markdown),
        headings: extractMarkdownHeadings(markdown),
        structuredResult,
        metaFp,
        version: { metaFp, contentHash },
        fetchKey:
          hydrated === undefined && omitsReport(entry, status.isTerminal) ? reportKey : null,
      };
    },
    [allAgents, childShells, fleetT, hydratedReports, threadId],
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

  // A layout effect registers before the passive effects of panels nested in Compare, which stay above it.
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds Compare's place in the App Escape layer stack while it is mounted
  useLayoutEffect(
    () =>
      pushEscapeLayer(() => {
        const state = useCockpitStore.getState();
        if (
          hasBlockingModal(state) ||
          state.navOverlayOpen ||
          isEditableElement(globalThis.document?.activeElement ?? null)
        ) {
          return false;
        }
        if (!cancelActiveVoiceCapture()) setCompareOpen(false);
        return true;
      }),
    [setCompareOpen],
  );

  const maxColumns = resolveMaxColumnsForWidth(containerWidth);
  // A displacement only describes the seat set and column capacity it happened in.
  const columnNotice =
    storedColumnNotice?.scopeKey === scopeKey && storedColumnNotice.maxColumns === maxColumns
      ? storedColumnNotice
      : null;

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

  /** Reads the live refs, so a jump waiting on evidence sees a request settle before React does. */
  const isSeatHydrationPending = useCallback(
    ({ fetchKey, status }: ResolvedCouncilSeat): boolean => {
      if (
        fetchKey === null ||
        completedHydrationIdsRef.current.has(fetchKey) ||
        failedHydrationIdsRef.current.has(fetchKey)
      ) {
        return false;
      }
      const wasTerminal = emptyHydrationIdsRef.current.get(fetchKey);
      return wasTerminal === undefined || (!wasTerminal && status.isTerminal);
    },
    [],
  );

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
  const queueColumnScrollSave = (seatId: string, scrollTop: number) => {
    const pending = pendingScrollsRef.current;
    if (pending !== null) clearTimeout(pending.timer);
    pendingScrollsRef.current = {
      generation: pending?.generation ?? getCouncilCacheGeneration(),
      topBySeatId: (pending?.topBySeatId ?? new Map<string, number>()).set(seatId, scrollTop),
      timer: setTimeout(flushColumnScrolls, COLUMN_SCROLL_SAVE_DELAY_MS),
    };
  };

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
  }, [
    activeQueuedJump,
    isSeatHydrationPending,
    openSeats,
    recordColumnScrollTop,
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

  // Observatory and Matrix read every seat's report and structured result; raw columns hydrate only open columns.
  // Open columns and projected blockers queue first, followed by prior-round seats for R1->R2 deltas without starving current seats.
  const hydratedSeats = useMemo(() => {
    const focusedSubagentId = scopeMemory?.passage?.seatId ?? null;
    const rank = (seat: ResolvedCouncilSeat) =>
      openSeats.includes(seat)
        ? 0
        : seat.entry.subagentId === focusedSubagentId || isProjectedBlocker(seat)
          ? 1
          : 2;
    const currentQueue = isAnalyticalView
      ? [...openSeats, ...seats.filter((seat) => rank(seat) > 0)].toSorted(
          (left, right) => rank(left) - rank(right),
        )
      : openSeats;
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

  const retryFailedReports = useCallback(() => {
    failedHydrationIdsRef.current.clear();
    setHydrationOutcomes((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, outcome]) => outcome !== "failed")),
    );
    drainHydrationRef.current?.();
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches omitted reports into the bounded cache and retries superseded or newly terminal seats
  useEffect(() => {
    const reconnected =
      connectionState === "connected" && prevConnectionStateRef.current !== "connected";
    prevConnectionStateRef.current = connectionState;
    if (reconnected && failedHydrationIdsRef.current.size > 0) retryFailedReports();

    const settle = (key: string, outcome: HydrationOutcome) =>
      setHydrationOutcomes((prev) => ({
        ...Object.fromEntries(
          Object.entries(prev).filter(([known]) => liveReportKeysRef.current.has(known)),
        ),
        [key]: outcome,
      }));
    const hydrate = (seat: ResolvedCouncilSeat) => {
      const { entry, status, metaFp, fetchKey: hydrationKey } = seat;
      const itemId = entry.turnItemId;
      if (
        hydrationKey === null ||
        itemId === null ||
        inFlightHydrationIdsRef.current.has(hydrationKey) ||
        !isSeatHydrationPending(seat) ||
        readCachedCouncilReport(threadId, entry.subagentId, itemId, metaFp) !== null
      ) {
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
            const textTruncated =
              resultText !== null && item?.resultTruncated ? { textTruncated: true as const } : {};
            const review = readCouncilReview(
              item?.structuredVerdict ?? entry.structuredVerdict,
              res.structuredResult,
            );
            const hasStructured = res.structuredResult?.status === "accepted";
            if (resultText === null && review === undefined && !hasStructured) {
              emptyHydrationIdsRef.current.set(hydrationKey, status.isTerminal);
              settle(hydrationKey, "empty");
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
                ...textTruncated,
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
                ...textTruncated,
                review,
                structuredResult: res.structuredResult ?? null,
                contentHash,
              },
            }));
          },
          () => {
            if (isCurrent()) {
              failedHydrationIdsRef.current.add(hydrationKey);
              settle(hydrationKey, "failed");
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
    drainHydrationRef.current = drain;
    drain(hydratedSeats);
  }, [
    connectionState,
    getTurnItem,
    hydratedSeats,
    isSeatHydrationPending,
    retryFailedReports,
    threadId,
  ]);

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
      (savedPassage.hadReport && !seat.status.isActive && !hasReadableEvidence(seat))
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
        hadReport: hasReadableEvidence(seat),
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

  /** Adds one column, displacing the oldest when the pane is full. */
  const openColumn = useCallback(
    (seatKey: string) => {
      if (effectiveOpenKeys.includes(seatKey)) return;
      if (maxColumns === 1 || effectiveOpenKeys.length < maxColumns) {
        commitOpenColumns(maxColumns === 1 ? [seatKey] : [...effectiveOpenKeys, seatKey], null);
        return;
      }
      const displaced = seats.find((seat) => seat.entry.key === effectiveOpenKeys[0]);
      commitOpenColumns([...effectiveOpenKeys.slice(1), seatKey], {
        scopeKey,
        maxColumns,
        totalSeats: seats.length,
        displacedTitle: displaced?.entry.title ?? null,
      });
    },
    [commitOpenColumns, effectiveOpenKeys, maxColumns, scopeKey, seats],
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

  const cancelQueuedJump = useCallback((seatId?: string) => {
    if (seatId !== undefined && queuedJumpRef.current?.seatId !== seatId) return;
    queuedJumpRef.current = null;
    setQueuedJump(null);
  }, []);

  const handleToggleSeat = (seatKey: string) => {
    if (maxColumns === 1) {
      commitOpenColumns([seatKey], null);
    } else if (!effectiveOpenKeys.includes(seatKey)) {
      openColumn(seatKey);
    } else if (effectiveOpenKeys.length > 1) {
      const closing = seats.find((seat) => seat.entry.key === seatKey);
      if (closing) cancelQueuedJump(closing.entry.subagentId);
      commitOpenColumns(
        effectiveOpenKeys.filter((key) => key !== seatKey),
        null,
      );
    }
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
      cancelQueuedJump();
      for (const seat of openSeats) {
        const matchedKey = findMatchingHeadingKey(seat.headings, targetKey) ?? targetKey;
        const containerEl = columnScrollRefs.current.get(seat.entry.key);
        if (containerEl && scrollSeatColumnToHeading(seat.entry.key, matchedKey)) {
          recordColumnScrollTop(seat.entry.subagentId, containerEl.scrollTop);
        }
      }
      patchCouncilScopeMemory(scopeKey, {
        ...freezeOpenColumnsPatch(),
        activeSyncHeadingKey: targetKey,
      });
    },
    [
      cancelQueuedJump,
      freezeOpenColumnsPatch,
      openSeats,
      recordColumnScrollTop,
      scopeKey,
      scrollSeatColumnToHeading,
    ],
  );

  const toMatrixInput = useCallback(
    (seat: ResolvedCouncilSeat): CouncilMatrixInput => ({
      agent: seat.entry,
      reportMarkdown: seat.markdown,
      structuredResult: seat.structuredResult,
      hasFullReport: seat.hasFullReport,
      // Raw Columns fetch only the open seats, so an unopened one is not loading.
      isLoading:
        !seat.hasFullReport &&
        seat.fetchKey !== null &&
        hydrationOutcomes[seat.fetchKey] === undefined &&
        hydratedSeats.includes(seat),
      needsOperatorAttention: seat.status.needsOperatorAttention,
      statusCode: seat.status.code,
    }),
    [hydratedSeats, hydrationOutcomes],
  );
  const matrixSeats = useMemo(() => seats.map(toMatrixInput), [seats, toMatrixInput]);
  const [buildCurrentMatrix] = useState(createCouncilMatrixBuilder);
  const [buildPreviousMatrix] = useState(createCouncilMatrixBuilder);
  const currentMatrix = useMemo(
    () => buildCurrentMatrix(matrixSeats, { unresolvedSeatCount: unresolvedSeatKeys.length }),
    [buildCurrentMatrix, matrixSeats, unresolvedSeatKeys.length],
  );
  const previousRoundMatrix = useMemo(
    () =>
      previousRoundSeats.length === 0
        ? null
        : buildPreviousMatrix(previousRoundSeats.map(toMatrixInput)),
    [buildPreviousMatrix, previousRoundSeats, toMatrixInput],
  );
  const roundDelta = useMemo(
    () => computeCouncilRoundDelta(previousRoundMatrix, currentMatrix),
    [currentMatrix, previousRoundMatrix],
  );
  const failedReportCount = hydratedSeats.filter(
    ({ fetchKey }) => fetchKey !== null && hydrationOutcomes[fetchKey] === "failed",
  ).length;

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
      cancelQueuedJump(seat.entry.subagentId);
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
      openColumn(seatKey);
    } else if (!hasRetainedOpenColumns) {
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
        openColumn(target.entry.key);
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
      openColumn,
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
      if (nextMode !== "columns") cancelQueuedJump();
    },
    [cancelQueuedJump, openColumnsForTopicJump, scopeKey, viewMode],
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

  /** Compares other seats while keeping the view the operator is in. */
  const compareAgents = useCallback(
    (agents: ReadonlyArray<FleetAgentEntry>, originalWaveId?: string) => {
      if (agents.length === 0) return;
      const targetScope = resolveCouncilScopeKey({
        threadId,
        candidateEntries: agents,
        allAgents,
        originalWaveId,
      });
      if (targetScope && readCouncilScopeMemory(targetScope.key)?.viewMode === undefined) {
        patchCouncilScopeMemory(targetScope.key, { viewMode });
      }
      openCompareWithKeys(
        threadId,
        agents.map((agent) => agent.key),
      );
    },
    [allAgents, openCompareWithKeys, threadId, viewMode],
  );

  const handleSelectAllWaves = useCallback(
    () => compareAgents(allAgents),
    [allAgents, compareAgents],
  );

  const handleMergeFollowUpWave = useCallback(
    (waveId: string) => {
      const extra = chronologicalWaves.find((wave) => wave.waveId === waveId)?.agents;
      if (extra) compareAgents([...new Set([...candidateEntries, ...extra])]);
    },
    [candidateEntries, chronologicalWaves, compareAgents],
  );

  const handleSelectRound = useCallback(
    (waveId: string) => {
      const wave = chronologicalWaves.find((candidate) => candidate.waveId === waveId);
      if (!wave || wave.agents.length === 0) return;
      setSelectedWaveIdForThread(threadId, waveId);
      compareAgents(wave.agents, waveId);
    },
    [chronologicalWaves, compareAgents, setSelectedWaveIdForThread, threadId],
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

  const viewModeLabels: Readonly<Record<CouncilViewMode, string>> = {
    observatory: t("Observatory"),
    matrix: t("Matrix"),
    columns: t("Raw Columns"),
  };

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
          className={`flex min-h-[var(--topbar-height)] flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3.5 py-1 ${
            isAnalyticalView ? "" : "border-b border-[var(--hairline-subtle)]/60"
          }`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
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
              <CouncilHeroHeader inline={true} roundSummary={currentMatrix.roundSummary} />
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

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <div
              role="group"
              aria-label={t("Council view mode")}
              className="mr-1 inline-flex items-center rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-0.5"
            >
              {VIEW_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={viewMode === mode}
                  onClick={() => handleSetViewMode(mode)}
                  className={`h-6 cursor-pointer rounded-[var(--radius-chip)] px-2 font-mono text-2xs font-medium ${
                    viewMode === mode
                      ? "bg-[var(--syn-cyan-surface)] text-[var(--syn-cyan)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {viewModeLabels[mode]}
                </button>
              ))}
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

        {failedReportCount > 0 ? (
          <div
            role="status"
            data-council-hydration-failed={String(failedReportCount)}
            className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline-subtle)]/60 bg-[var(--status-needs-you-surface)] px-3.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
          >
            <span className="min-w-0">
              {failedReportCount === 1
                ? t("1 report could not be loaded. Its findings are not counted.")
                : t("{count} reports could not be loaded. Their findings are not counted.", {
                    count: failedReportCount,
                  })}
            </span>
            <button
              type="button"
              data-council-retry-reports="true"
              onClick={retryFailedReports}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/50 px-2 font-mono font-medium hover:bg-[var(--surface-hover)]"
            >
              <RotateCw className="h-3 w-3" aria-hidden="true" />
              {t("Retry")}
            </button>
          </div>
        ) : null}

        {isAnalyticalView ? null : (
          <div className="space-y-1.5 px-3.5 py-2">
            {seats.length > 0 ? (
              <CouncilHeroHeader roundSummary={currentMatrix.roundSummary}>
                <NextBlockerButton
                  activeIndex={rawActiveBlockerIndex}
                  total={rawBlockers.length}
                  onNext={handleNextRawBlocker}
                />
              </CouncilHeroHeader>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 empty:hidden">
              <CouncilRoundPills rounds={councilRoundTabs} onSelectRound={handleSelectRound} />
              <CouncilDeltaPills roundDelta={roundDelta} />
            </div>
            <CouncilResolvedTopics
              roundDelta={roundDelta}
              previousRoundNumber={previousRoundNumber}
              onSelect={handleSelectResolvedTopic}
            />

            <CouncilOverviewBar
              marks={rawOverviewMarks}
              showMarks={true}
              blockers={rawBlockers}
              onSelectBlocker={handleJumpToRawBlocker}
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
                            <SeatPortrait seat={seat} ringClass="ring-[var(--surface-active)]" />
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
                          <SeatNumber seatIndex={seat.seatIndex} />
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
                        <SeatStateBadge seat={seat} />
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

            <CouncilOverlaps collisions={workingSetCollisions} />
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
                seats={matrixSeats}
                viewMode={viewMode}
                matrix={currentMatrix}
                scopeKey={scopeKey}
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
            const modelEffort = formatCompactModelEffort(seat.entry.model, seat.entry.effort, true);
            const focusedLocalHeading = focusedHeadingBySeatId[seat.entry.subagentId] ?? null;
            const outlineOpen = openOutlineBySeatKey[seat.entry.key] === true;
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
                    <SeatPortrait seat={seat} ringClass="ring-[var(--surface-panel)]" />
                    <SeatNumber seatIndex={seat.seatIndex} />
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
                    <SeatStateBadge seat={seat} />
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
                    const seatId = seat.entry.subagentId;
                    if (queuedJumpRef.current?.seatId === seatId) cancelQueuedJump(seatId);
                    restoredScrollScopeByNodeRef.current.set(
                      event.currentTarget,
                      `${scopeKey ?? ""}:${seatId}`,
                    );
                    if (!hasRetainedOpenColumns) {
                      patchCouncilScopeMemory(scopeKey, freezeOpenColumnsPatch());
                    }
                    queueColumnScrollSave(seatId, event.currentTarget.scrollTop);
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

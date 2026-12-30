import { Check, Eye, Link2, List, Pin, X } from "lucide-react";
import { useMemo, useState } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import { formatCompactTokens, type LightboxImage } from "../../state/cockpitHelpers.ts";
import {
  findMatchingHeadingKey,
  formatCouncilVerdictLabel,
  type CouncilVerdictKind,
  type MarkdownHeadingAnchor,
} from "../../state/councilCompareHelpers.ts";
import type { CouncilMatrixData, CouncilRoundDelta } from "../../state/councilMatrix.ts";
import {
  formatSeatIdentityBadge,
  isSeatResultSuperseded,
  type CouncilReportChangeNotice,
  type SavedCouncilPassage,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { parseWorkspaceDiffStat } from "../../state/neuralTape.ts";
import {
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../../state/providerOptions.ts";
import { formatCompactModelEffort } from "../../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  formatPausedReason,
  resolveTotalTokens,
} from "../../state/subagentFormat.ts";
import { AgentPortrait } from "../AgentPortrait.tsx";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { ProviderIcon } from "../ProviderIcons.tsx";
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
} from "../synaptic/CouncilHandoffParts.tsx";
import { CouncilStateGlyph, type CouncilVisualStateKind } from "../synaptic/SeatExceptionGlyph.tsx";
import { DiffTapeBar } from "../synaptic/SynapticMeters.tsx";
import {
  hasReadableEvidence,
  isBlockingVerdict,
  type ResolvedCouncilSeat,
} from "./useCouncilReportHydration.ts";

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

const FINDING_TONES = { blocker: "block", major: "changes", minor: "neutral" } as const;

export interface SyncSectionPill {
  readonly key: string;
  readonly label: string;
  readonly matchCount: number;
}

export interface ColumnLimitNotice {
  readonly scopeKey: string | null;
  readonly maxColumns: number;
  readonly totalSeats: number;
  readonly displacedTitle: string | null;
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

export interface CouncilRawColumnsHeaderProps {
  readonly seats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly openSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly openKeySet: ReadonlySet<string>;
  readonly roundSummary: CouncilMatrixData["roundSummary"];
  readonly savedPassage: SavedCouncilPassage | null;
  readonly councilRoundTabs: ReadonlyArray<CouncilRoundTabItem>;
  readonly roundDelta: CouncilRoundDelta | null;
  readonly previousRoundNumber: number | null;
  readonly columnNotice: ColumnLimitNotice | null;
  readonly activeSyncHeadingKey: string | null;
  readonly workingSetCollisions: ReadonlyArray<{
    readonly path: string;
    readonly seatTitles: ReadonlyArray<string>;
  }>;
  readonly onJumpToRawBlocker: (seatKey: string) => void;
  readonly onSelectRound: (waveId: string) => void;
  readonly onSelectResolvedTopic: (topicKey: string) => void;
  readonly onDismissRawNotices: () => void;
  readonly onToggleSeat: (seatKey: string) => void;
  readonly onDismissColumnNotice: () => void;
  readonly onSyncAllToSection: (targetKey: string) => void;
}

export function CouncilRawColumnsHeader({
  seats,
  openSeats,
  openKeySet,
  roundSummary,
  savedPassage,
  councilRoundTabs,
  roundDelta,
  previousRoundNumber,
  columnNotice,
  activeSyncHeadingKey,
  workingSetCollisions,
  onJumpToRawBlocker,
  onSelectRound,
  onSelectResolvedTopic,
  onDismissRawNotices,
  onToggleSeat,
  onDismissColumnNotice,
  onSyncAllToSection,
}: CouncilRawColumnsHeaderProps) {
  const t = useT("council");
  const sectionSyncPills = useMemo(() => buildSectionSyncPills(openSeats), [openSeats]);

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
  }, [savedPassage, seats]);

  const focusedSeatId = savedPassage?.seatId ?? null;
  const rawBlockers = useMemo<ReadonlyArray<CouncilBlockerJumpItem>>(() => {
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
  }, [focusedSeatId, seats]);

  const rawOverviewMarks = useMemo<ReadonlyArray<CouncilOverviewMarkSeat>>(
    () =>
      seats.map((seat) => ({
        key: seat.entry.key,
        seatIndex: seat.seatIndex,
        title: seat.entry.title,
        kind: resolveSeatVisualState(seat),
        selected: seat.entry.subagentId === focusedSeatId,
      })),
    [focusedSeatId, seats],
  );

  const rawActiveBlockerIndex = rawBlockers.findIndex((blocker) => blocker.selected);

  const handleNextRawBlocker = () => {
    if (rawBlockers.length === 0) return;
    const nextIdx =
      rawActiveBlockerIndex < 0 ? 0 : (rawActiveBlockerIndex + 1) % rawBlockers.length;
    onJumpToRawBlocker(rawBlockers[nextIdx]!.seatKey);
  };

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

  return (
    <div className="space-y-1.5 px-3.5 py-2">
      {seats.length > 0 ? (
        <CouncilHeroHeader roundSummary={roundSummary}>
          <NextBlockerButton
            activeIndex={rawActiveBlockerIndex}
            total={rawBlockers.length}
            onNext={handleNextRawBlocker}
          />
        </CouncilHeroHeader>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 empty:hidden">
        <CouncilRoundPills rounds={councilRoundTabs} onSelectRound={onSelectRound} />
        <CouncilDeltaPills roundDelta={roundDelta} />
      </div>
      <CouncilResolvedTopics
        roundDelta={roundDelta}
        previousRoundNumber={previousRoundNumber}
        onSelect={onSelectResolvedTopic}
      />

      <CouncilOverviewBar
        marks={rawOverviewMarks}
        showMarks={true}
        blockers={rawBlockers}
        onSelectBlocker={onJumpToRawBlocker}
      />

      <CouncilChangeNotices notices={rawColumnChangeNotices} onDismiss={onDismissRawNotices} />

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
          const modelEffort = formatCompactModelEffort(seat.entry.model, seat.entry.effort, true);
          return (
            <button
              key={seat.entry.key}
              type="button"
              aria-pressed={isOpen}
              data-verdict-seat-key={seat.entry.key}
              data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
              data-seat-state={resolveSeatVisualState(seat)}
              onClick={() => onToggleSeat(seat.entry.key)}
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
            onClick={onDismissColumnNotice}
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
                onClick={() => onSyncAllToSection(pill.key)}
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
  );
}

export interface CouncilRawColumnsProps {
  readonly openSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly pinnedSet: ReadonlySet<string>;
  readonly focusedHeadingBySeatId: Readonly<
    Record<string, { readonly id?: string | undefined; readonly normalizedKey: string }>
  >;
  readonly projectRoot: string | null;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onInspectSeat: (entry: FleetAgentEntry) => void;
  readonly onTogglePin: (seatKey: string) => void;
  readonly onToggleSeat: (seatKey: string) => void;
  readonly onColumnOutlineClick: (
    seat: ResolvedCouncilSeat,
    heading: MarkdownHeadingAnchor,
  ) => void;
  readonly onSyncAllToSection: (targetKey: string) => void;
  readonly registerColumnScrollNode: (seatKey: string, node: HTMLDivElement | null) => void;
  readonly onColumnScroll: (seat: ResolvedCouncilSeat, scrollEl: HTMLDivElement) => void;
}

export function CouncilRawColumns({
  openSeats,
  pinnedSet,
  focusedHeadingBySeatId,
  projectRoot,
  onOpenImage,
  onInspectSeat,
  onTogglePin,
  onToggleSeat,
  onColumnOutlineClick,
  onSyncAllToSection,
  registerColumnScrollNode,
  onColumnScroll,
}: CouncilRawColumnsProps) {
  const t = useT("council");
  const [openOutlineBySeatKey, setOpenOutlineBySeatKey] = useState<
    Readonly<Record<string, boolean>>
  >({});

  if (openSeats.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--ink-muted)]">
        {t("No seats available to compare on this thread yet.")}
      </div>
    );
  }

  const visibleCount = openSeats.length;
  const columnGridClass =
    visibleCount <= 1 ? "grid-cols-1" : visibleCount === 2 ? "grid-cols-2" : "grid-cols-3";

  return (
    <div className={`grid min-h-0 flex-1 gap-2.5 overflow-hidden p-3 ${columnGridClass}`}>
      {openSeats.map((seat) => {
        const modelEffort = formatCompactModelEffort(seat.entry.model, seat.entry.effort, true);
        const focusedLocalHeading = focusedHeadingBySeatId[seat.entry.subagentId] ?? null;
        const outlineOpen = openOutlineBySeatKey[seat.entry.key] === true;
        const isPinned = pinnedSet.has(seat.entry.key);
        const totalTokens = resolveTotalTokens(seat.entry.tokenUsage);
        const workspace = seat.entry.workspace?.status === "ready" ? seat.entry.workspace : null;
        const diffStat = workspace === null ? null : parseWorkspaceDiffStat(workspace.diffStat);
        const effectiveCompletedAtMs =
          seat.entry.completedAtMs ??
          (seat.status.isTerminal && seat.entry.updatedAtMs > 0 ? seat.entry.updatedAtMs : null);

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
                        outlineOpen ? "bg-[var(--surface-active)] text-[var(--ink-primary)]" : ""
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
                    onClick={() => onInspectSeat(seat.entry)}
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
                    onClick={() => onTogglePin(seat.entry.key)}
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
                      onClick={() => onToggleSeat(seat.entry.key)}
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
                        onClick={() => onColumnOutlineClick(seat, heading)}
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
                      onClick={() => onSyncAllToSection(focusedLocalHeading.normalizedKey)}
                      className="ml-auto cursor-pointer rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                    >
                      {t("Sync all")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div
              ref={(node) => registerColumnScrollNode(seat.entry.key, node)}
              data-compare-scroll-key={seat.entry.key}
              onScroll={(event) => onColumnScroll(seat, event.currentTarget)}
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
                      reason: formatPausedReason(seat.entry.pause, seat.entry.executionTimeoutMs),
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
  );
}

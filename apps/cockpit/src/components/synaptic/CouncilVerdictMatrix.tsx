import { AlertTriangle, Columns2 } from "lucide-react";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-council.css";
import { useT, type Translator } from "../../i18n/index.ts";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  buildCouncilMatrix,
  councilSeverityRank,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  resolveDefaultCouncilFocus,
  selectCappedCouncilSeatKeys,
  selectCouncilBlockerTargets,
  type CouncilBlockerTarget,
  type CouncilCellSeverity,
  type CouncilCellStance,
  type CouncilMatrixData,
  type CouncilMatrixInput,
  type CouncilMatrixSeat,
  type CouncilMatrixTopicRow,
  type CouncilRoundDelta,
} from "../../state/councilMatrix.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  formatSeatIdentityBadge,
  isSeatResultSuperseded,
  patchCouncilScopeMemory,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  subscribeCouncilScopeMemory,
  type CouncilReportChangeNotice,
  type SavedCouncilPassage,
  type SeatResultVersion,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { parseWorkspaceDiffStat } from "../../state/neuralTape.ts";
import { seatColorStyle } from "../../state/subagentFormat.ts";
import {
  CouncilChangeNotices,
  CouncilHeroHeader,
  CouncilOverviewBar,
  CouncilRoundProgressionBar,
  CouncilStateGlyph,
  type CouncilOverviewMarkSeat,
  type CouncilRoundTabItem,
  type CouncilVisualStateKind,
} from "./CouncilHandoffParts.tsx";
import { CouncilObservatory } from "./CouncilObservatory.tsx";
import { CouncilReadingDesk } from "./CouncilReadingDesk.tsx";
import { DiffTapeBar } from "./SynapticMeters.tsx";

export type CouncilVerdictMatrixSeatInput = CouncilMatrixInput;

export interface CouncilWorkingSetCollision {
  readonly path: string;
  readonly seatTitles: ReadonlyArray<string>;
}

export interface CouncilVerdictMatrixProps {
  readonly threadId: string;
  readonly threadTitle?: string | null | undefined;
  readonly seats: ReadonlyArray<CouncilVerdictMatrixSeatInput>;
  readonly viewMode?: "observatory" | "matrix" | undefined;
  readonly precomputedMatrix?: CouncilMatrixData | undefined;
  readonly scopeKey?: string | null | undefined;
  readonly seatVersionsByKey?: ReadonlyMap<string, SeatResultVersion> | undefined;
  readonly externalChangeNotices?: ReadonlyArray<CouncilReportChangeNotice> | undefined;
  readonly onDismissExternalNotices?: (() => void) | undefined;
  readonly rounds?: ReadonlyArray<CouncilRoundTabItem> | undefined;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly currentRoundNumber?: number | null | undefined;
  readonly previousRoundNumber?: number | null | undefined;
  readonly workingSetCollisions?: ReadonlyArray<CouncilWorkingSetCollision> | undefined;
  readonly onSelectRound?: ((waveId: string) => void) | undefined;
  readonly onSelectResolvedTopic?: ((topicKey: string) => void) | undefined;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
  readonly onOpenRawReport?: ((seat: CouncilMatrixSeat, topicKey: string) => void) | undefined;
  readonly onSwitchToRawColumns?: (() => void) | undefined;
}

type SeatPillTone = "approve" | "block" | "failed" | "approval" | "changes" | "working" | "neutral";
type SeatReportState = "working" | "missing" | "ready";

const SEAT_STRIP_CAP = 16;
const ICON_SIZE = 14;

function seatReportState(input: CouncilVerdictMatrixSeatInput | undefined): SeatReportState {
  if (input === undefined) return "missing";
  if (input.agent.isActive || input.isLoading) return "working";
  return input.reportMarkdown.trim().length === 0 && input.structuredResult === null
    ? "missing"
    : "ready";
}

function visualStateOfSeat(seat: CouncilMatrixSeat): CouncilVisualStateKind {
  if (seat.exceptionKind === "approval") return "approval";
  if (seat.exceptionKind === "failed") return "failed";
  if (seat.exceptionKind === "blocking") return "blocking";
  if (seat.reportState === "pending" || seat.reportState === "missing") return "pending";
  return "completed";
}

function resolveSeatPill(
  seat: CouncilMatrixSeat,
  input: CouncilVerdictMatrixSeatInput | undefined,
  t: Translator,
): {
  readonly label: string;
  readonly tone: SeatPillTone;
  readonly glyph: CouncilVisualStateKind | null;
} {
  if (seat.exceptionKind === "approval") {
    return { label: t("NEEDS APPROVAL"), tone: "approval", glyph: "approval" };
  }
  if (seat.attentionLabel)
    return { label: t(seat.attentionLabel), tone: "approval", glyph: "pending" };
  if (input?.agent.isFailed) {
    return { label: t("FAILED RUN"), tone: "failed", glyph: "failed" };
  }
  if (input?.agent.isActive || input?.isLoading) {
    return { label: t("WORKING"), tone: "working", glyph: "pending" };
  }
  const { verdict } = seat;
  switch (verdict.kind) {
    case "block":
      return {
        label:
          verdict.blockersCount > 0
            ? t("BLOCK ({count})", { count: verdict.blockersCount })
            : t("BLOCK"),
        tone: "block",
        glyph: "blocking",
      };
    case "changes":
      return { label: t("CHANGES"), tone: "changes", glyph: null };
    case "warning":
      return { label: t("WARNING"), tone: "changes", glyph: null };
    case "approve":
      return { label: t("APPROVE"), tone: "approve", glyph: "completed" };
    case "neutral":
      return {
        label: input?.agent.isStopped ? t("STOPPED") : t("DONE"),
        tone: "neutral",
        glyph: null,
      };
  }
}

function SeatVerdictCard({
  seat,
  input,
  focused,
  onInspectSeat,
}: {
  readonly seat: CouncilMatrixSeat;
  readonly input: CouncilVerdictMatrixSeatInput | undefined;
  readonly focused: boolean;
  readonly onInspectSeat: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("council");
  const pill = resolveSeatPill(seat, input, t);
  const report = seatReportState(input);
  const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
  const workspace = input?.agent.workspace?.status === "ready" ? input.agent.workspace : null;
  const diffStat = workspace === null ? null : parseWorkspaceDiffStat(workspace.diffStat);
  const meta = [
    seat.modelLabel,
    seat.tokenCount === null
      ? null
      : t("{tokens} tok", { tokens: formatCompactTokens(seat.tokenCount) }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      type="button"
      className="syn-council-seat-card"
      style={seatColorStyle(seat.providerColorVar)}
      data-provider={seat.providerKey}
      data-seat-key={seat.key}
      data-council-focus={JSON.stringify(["card", seat.subagentId])}
      data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
      data-seat-state={visualStateOfSeat(seat)}
      data-focused-seat={focused ? "true" : undefined}
      data-report={report}
      title={t("Inspect {title}", { title: seat.title })}
      onClick={() => {
        if (input) onInspectSeat(input.agent);
      }}
    >
      <span className="syn-council-seat-head">
        {seatBadge !== null ? (
          <span className="syn-council-seat-num" data-seat-index-badge={String(seat.seatIndex)}>
            {seatBadge}
          </span>
        ) : null}
        <span className="syn-council-seat-title">{seat.title}</span>
      </span>
      <span className="syn-council-seat-meta">{meta || seat.providerKey}</span>
      <span className="syn-council-seat-foot">
        <span className="syn-council-verdict" data-tone={pill.tone} data-seat-state={pill.glyph}>
          {pill.glyph !== null ? <CouncilStateGlyph kind={pill.glyph} /> : null}
          {pill.label}
        </span>
        {report === "missing" ? (
          <span className="syn-council-report-missing">{t("No report yet")}</span>
        ) : null}
        {workspace !== null && (diffStat !== null || workspace.commitCount > 0) ? (
          <DiffTapeBar
            stat={diffStat}
            commitCount={workspace.commitCount}
            dirtyFileCount={workspace.dirtyFileCount}
            className="syn-council-seat-diff"
          />
        ) : null}
      </span>
    </button>
  );
}

/** Distinct geometric glyph per cell stance & severity so silent is never confused with pass. */
function MatrixCellGlyph({
  severity,
  stance,
}: {
  readonly severity: CouncilCellSeverity;
  readonly stance: CouncilCellStance;
}) {
  if (stance === "silent" || severity === "na") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="silent"
      >
        <circle cx={7} cy={7} r={4.2} fill="none" stroke="currentColor" strokeWidth={1.3} />
      </svg>
    );
  }
  if (stance === "explicit_pass" || severity === "pass") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="pass"
      >
        <path
          d="M2.8 7.4L5.8 10.2L11.4 3.8"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (severity === "blocker") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph="blocker"
      >
        <path
          d="M2.5 9.8L7 4.2L11.5 9.8"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
    );
  }
  if (severity === "major" || severity === "risk") {
    return (
      <svg
        viewBox="0 0 14 14"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
        data-cell-glyph={severity}
      >
        <path
          d="M7 1.8L12.2 7L7 12.2L1.8 7Z"
          fill="currentColor"
          fillOpacity={0.22}
          stroke="currentColor"
          strokeWidth={1.5}
        />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 14 14"
      width={13}
      height={13}
      aria-hidden="true"
      focusable="false"
      data-cell-glyph={severity}
    >
      <circle cx={7} cy={7} r={3.2} fill="currentColor" />
    </svg>
  );
}

function bestSeatForTopicRow(matrix: CouncilMatrixData, row: CouncilMatrixTopicRow): string | null {
  let bestKey: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const seat of matrix.seats) {
    const cell = row.cellsBySeatKey[seat.key];
    if (!cell || cell.stance === "silent") continue;
    const rank = councilSeverityRank(cell.severity);
    if (rank < bestRank) {
      bestRank = rank;
      bestKey = seat.key;
    }
  }
  return bestKey ?? matrix.seats[0]?.key ?? null;
}

function CompactFindingsMatrix({
  matrix,
  visibleSeats,
  selectedTopicKey,
  selectedSeatKey,
  roundDelta,
  scrollRef,
  onScroll,
  onSelectCoordinate,
}: {
  readonly matrix: CouncilMatrixData;
  readonly visibleSeats: ReadonlyArray<CouncilMatrixSeat>;
  readonly selectedTopicKey: string | null;
  readonly selectedSeatKey: string | null;
  readonly roundDelta?: CouncilRoundDelta | null | undefined;
  readonly scrollRef: (el: HTMLDivElement | null) => void;
  readonly onScroll: (scrollTop: number) => void;
  readonly onSelectCoordinate: (coord: {
    readonly topicKey: string;
    readonly seatKey: string | null;
  }) => void;
}) {
  const t = useT("council");
  const gridStyle = {
    "--syn-council-seats": String(Math.max(1, visibleSeats.length)),
  } as CSSProperties;

  return (
    <section
      aria-label={t("Compact findings matrix")}
      className="syn-council-panel syn-council-matrix syn-surface"
      data-council-compact-matrix="true"
    >
      <div className="syn-council-panel-head syn-council-mono">
        <span>{t("Findings matrix")}</span>
        <span>
          {matrix.rows.length === 1
            ? t("· {count} topic", { count: matrix.rows.length })
            : t("· {count} topics", { count: matrix.rows.length })}
        </span>
      </div>
      <div
        ref={scrollRef}
        className="syn-council-matrix-scroll"
        style={gridStyle}
        onScroll={(event) => onScroll(event.currentTarget.scrollTop)}
      >
        <div className="syn-council-matrix-row syn-council-matrix-head syn-council-mono">
          <span className="syn-council-matrix-sticky">{t("Topic")}</span>
          {visibleSeats.map((seat) => {
            const seatBadge = formatSeatIdentityBadge(seat.seatIndex, t);
            return (
              <span
                key={seat.key}
                className="syn-council-head-seat"
                title={seat.title}
                style={seatColorStyle(seat.providerColorVar)}
                data-seat-index={seat.seatIndex === null ? undefined : String(seat.seatIndex)}
              >
                <span className="syn-council-dot" aria-hidden="true" />
                {seatBadge !== null ? (
                  <span className="syn-council-seat-num">{seatBadge}</span>
                ) : null}
                <span>{seat.title}</span>
              </span>
            );
          })}
        </div>
        {matrix.rows.length === 0 ? (
          <p className="syn-council-empty">{t("No findings to align yet.")}</p>
        ) : (
          matrix.rows.map((row) => {
            const isSelectedRow = row.topicKey === selectedTopicKey;
            const displayTopic = formatCouncilTopicLabel(row.topicKey, row.topicLabel, t);
            const deltaStatus = roundDelta?.statusByTopicKey[row.topicKey] ?? null;
            return (
              <div
                key={row.topicKey}
                className="syn-council-matrix-row"
                data-matrix-row={row.topicKey}
                data-selected-row={isSelectedRow ? "true" : "false"}
                data-divergent={row.hasDivergence ? "true" : "false"}
                data-severity={row.highestSeverity}
              >
                <button
                  type="button"
                  className="syn-council-topic syn-council-matrix-sticky"
                  aria-pressed={isSelectedRow}
                  data-topic-key={row.topicKey}
                  data-severity={row.highestSeverity}
                  onClick={() =>
                    onSelectCoordinate({
                      topicKey: row.topicKey,
                      seatKey: bestSeatForTopicRow(matrix, row),
                    })
                  }
                >
                  {row.hasDivergence ? (
                    <span
                      className="syn-council-divergence"
                      title={t("Seats diverge on this topic")}
                    />
                  ) : null}
                  <span className="syn-council-topic-label">{displayTopic}</span>
                  {deltaStatus !== null ? (
                    <span className="syn-council-delta-badge" data-topic-delta={deltaStatus}>
                      {deltaStatus === "new" ? t("NEW") : t("PERSISTENT")}
                    </span>
                  ) : null}
                </button>
                {visibleSeats.map((seat) => {
                  const cell = row.cellsBySeatKey[seat.key];
                  const severity: CouncilCellSeverity = cell?.severity ?? "na";
                  const stance: CouncilCellStance = cell?.stance ?? "silent";
                  const isSelectedCell = isSelectedRow && seat.key === selectedSeatKey;
                  const cellText = cell
                    ? formatCouncilCellLabel(cell, row.topicKey, t)
                    : t("Not raised");
                  const cellTitle =
                    stance === "silent"
                      ? `${seat.title}: ${cellText} (${t("SILENT ≠ PASS")})`
                      : `${seat.title}: ${formatCouncilSeverityLabel(severity, t)} · ${cellText}`;
                  return (
                    <button
                      key={seat.key}
                      type="button"
                      className="syn-council-cell-btn"
                      aria-pressed={isSelectedCell}
                      aria-label={`${seat.title} · ${displayTopic} · ${
                        stance === "silent"
                          ? t("SILENT ≠ PASS")
                          : formatCouncilSeverityLabel(severity, t)
                      }`}
                      title={cellTitle}
                      data-matrix-cell={`${row.topicKey}::${seat.key}`}
                      data-cell-topic-key={row.topicKey}
                      data-cell-seat-key={seat.key}
                      data-council-focus={JSON.stringify(["cell", seat.subagentId, row.topicKey])}
                      data-stance={stance}
                      data-severity={severity}
                      onClick={() =>
                        onSelectCoordinate({
                          topicKey: row.topicKey,
                          seatKey: seat.key,
                        })
                      }
                    >
                      <MatrixCellGlyph severity={severity} stance={stance} />
                      <span className="syn-council-cell-code">
                        {stance === "silent"
                          ? "–"
                          : stance === "explicit_pass"
                            ? t("PASS")
                            : formatCouncilSeverityLabel(severity, t)}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

export function CouncilVerdictMatrix({
  threadId,
  threadTitle,
  seats,
  viewMode = "observatory",
  precomputedMatrix,
  scopeKey: explicitScopeKey,
  seatVersionsByKey: explicitVersionsByKey,
  externalChangeNotices,
  onDismissExternalNotices,
  rounds,
  roundDelta = null,
  currentRoundNumber = null,
  previousRoundNumber = null,
  workingSetCollisions,
  onSelectRound,
  onSelectResolvedTopic,
  onInspectSeat,
  onOpenRawReport,
  onSwitchToRawColumns,
}: CouncilVerdictMatrixProps) {
  const t = useT("council");
  const matrix = useMemo(
    () => precomputedMatrix ?? buildCouncilMatrix(seats),
    [precomputedMatrix, seats],
  );
  const blockerTargets = useMemo(() => selectCouncilBlockerTargets(matrix), [matrix]);
  const defaultFocus = useMemo(() => resolveDefaultCouncilFocus(matrix), [matrix]);
  const loneBlockerSet = useMemo(
    () => new Set(matrix.roundSummary.loneBlockerSeatKeys),
    [matrix.roundSummary.loneBlockerSeatKeys],
  );

  const storedTopicKey = useCockpitStore(
    (state) => state.councilTopicKeyByThreadId[threadId] ?? null,
  );
  const setCouncilTopicKeyForThread = useCockpitStore((state) => state.setCouncilTopicKeyForThread);

  const effectiveScopeKey = useMemo(() => {
    if (explicitScopeKey !== undefined) return explicitScopeKey;
    return (
      resolveCouncilScopeKey({
        threadId,
        candidateEntries: seats.map((seat) => seat.agent),
      })?.key ?? null
    );
  }, [explicitScopeKey, seats, threadId]);

  const effectiveVersionsByKey = useMemo<ReadonlyMap<string, SeatResultVersion>>(() => {
    if (explicitVersionsByKey !== undefined) return explicitVersionsByKey;
    const map = new Map<string, SeatResultVersion>();
    for (const seat of seats) {
      const hasContent = seat.reportMarkdown.trim().length > 0 || seat.structuredResult !== null;
      map.set(seat.agent.key, {
        metaFp: computeSeatMetaFingerprint(seat.agent),
        contentHash: hasContent
          ? computeReportContentHash(seat.reportMarkdown, undefined, seat.structuredResult)
          : null,
      });
    }
    return map;
  }, [explicitVersionsByKey, seats]);

  const [showAllSeats, setShowAllSeats] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const revealSeat = useRef<string | null>(null);
  const matrixScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceScrollElRef = useRef<HTMLDivElement | null>(null);
  const evidenceCardRefs = useRef<Map<string, HTMLElement>>(new Map());

  const scopeMemory = useSyncExternalStore(
    subscribeCouncilScopeMemory,
    () => readCouncilScopeMemory(effectiveScopeKey),
    () => null,
  );

  const seatsBySubagentId = useMemo(
    () => new Map(matrix.seats.map((seat) => [seat.subagentId, seat])),
    [matrix.seats],
  );

  // Detect changed or missing reports for the previously focused seat passage.
  const reconciliation = useMemo(() => {
    const noticesBySeatId = new Map<string, CouncilReportChangeNotice>();
    let survivingPassageSeatKey: string | null = null;
    const savedPassage = scopeMemory?.passage ?? null;
    if (savedPassage !== null) {
      const currentSeat = seatsBySubagentId.get(savedPassage.seatId);
      const currentVersion = currentSeat ? effectiveVersionsByKey.get(currentSeat.key) : undefined;
      if (
        currentSeat === undefined ||
        (savedPassage.hadReport && currentSeat.reportState === "missing")
      ) {
        noticesBySeatId.set(savedPassage.seatId, {
          kind: "missing",
          seatId: savedPassage.seatId,
          seatIndex: savedPassage.seatIndex,
          seatTitle: savedPassage.seatTitle,
        });
      } else if (
        currentVersion !== undefined &&
        isSeatResultSuperseded(savedPassage, currentVersion)
      ) {
        survivingPassageSeatKey = currentSeat.key;
        noticesBySeatId.set(savedPassage.seatId, {
          kind: "changed",
          seatId: savedPassage.seatId,
          seatIndex: currentSeat.seatIndex,
          seatTitle: currentSeat.title,
        });
      } else {
        survivingPassageSeatKey = currentSeat.key;
      }
    }
    return {
      passageSeatKey: survivingPassageSeatKey,
      notices: [...noticesBySeatId.values()],
    };
  }, [effectiveVersionsByKey, scopeMemory?.passage, seatsBySubagentId]);

  const savedTopicKey =
    scopeMemory?.topicKey ?? (effectiveScopeKey === null ? storedTopicKey : null);
  const selectedRow =
    (savedTopicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === savedTopicKey)) ??
    (defaultFocus.topicKey === null
      ? undefined
      : matrix.rows.find((row) => row.topicKey === defaultFocus.topicKey)) ??
    matrix.rows[0] ??
    null;

  const savedSeatKey = scopeMemory?.seatKey ?? reconciliation.passageSeatKey;
  const activeSeatKey =
    savedSeatKey !== null && matrix.seats.some((seat) => seat.key === savedSeatKey)
      ? savedSeatKey
      : defaultFocus.seatKey;

  const inputsByKey = useMemo(() => new Map(seats.map((seat) => [seat.agent.key, seat])), [seats]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restore the nested scrollers before the first paint of a revisited wave
  useLayoutEffect(() => {
    const saved = readCouncilScopeMemory(effectiveScopeKey);
    if (bodyRef.current) bodyRef.current.scrollTop = saved?.bodyScrollTop ?? 0;
    if (stripRef.current) stripRef.current.scrollLeft = saved?.stripScrollLeft ?? 0;
    if (matrixScrollElRef.current)
      matrixScrollElRef.current.scrollLeft = saved?.matrixScrollLeft ?? 0;
    if (saved?.matrixScrollTop !== undefined && matrixScrollElRef.current) {
      matrixScrollElRef.current.scrollTop = saved.matrixScrollTop;
    }
    if (saved?.evidenceScrollTop !== undefined && evidenceScrollElRef.current) {
      evidenceScrollElRef.current.scrollTop = saved.evidenceScrollTop;
    }
  }, [effectiveScopeKey]);

  const selectCoordinate = useCallback(
    ({
      seatKey,
      topicKey,
    }: {
      readonly seatKey: string | null;
      readonly topicKey: string | null;
    }) => {
      const seat =
        seatKey === null ? undefined : matrix.seats.find((candidate) => candidate.key === seatKey);
      const passage: SavedCouncilPassage | undefined = seat
        ? {
            seatId: seat.subagentId,
            seatIndex: seat.seatIndex,
            seatTitle: seat.title,
            metaFp: effectiveVersionsByKey.get(seat.key)?.metaFp ?? "",
            contentHash: effectiveVersionsByKey.get(seat.key)?.contentHash ?? null,
            hadReport: seat.reportState === "ready",
          }
        : undefined;
      patchCouncilScopeMemory(effectiveScopeKey, {
        ...(topicKey !== null ? { topicKey } : {}),
        seatKey,
        ...(passage !== undefined ? { passage } : {}),
      });
      if (topicKey !== null) {
        setCouncilTopicKeyForThread(threadId, topicKey);
      }
    },
    [
      effectiveScopeKey,
      effectiveVersionsByKey,
      matrix.seats,
      setCouncilTopicKeyForThread,
      threadId,
    ],
  );

  const jumpToBlockerTarget = useCallback(
    (target: CouncilBlockerTarget) => {
      revealSeat.current = target.seatKey;
      selectCoordinate({
        seatKey: target.seatKey,
        topicKey: target.topicKey ?? selectedRow?.topicKey ?? null,
      });
    },
    [selectCoordinate, selectedRow?.topicKey],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scroll the focused Reading Desk card into view after a blocker jump commits
  useLayoutEffect(() => {
    const key = revealSeat.current;
    if (key === null) return;
    const card = evidenceCardRefs.current.get(key);
    if (!card) return;
    revealSeat.current = null;
    card
      .querySelector<HTMLElement>("[data-report-seat]")
      ?.scrollIntoView?.({ block: "center", inline: "nearest" });
  });

  const activeBlockerIndex = useMemo(() => {
    if (activeSeatKey === null) return -1;
    return blockerTargets.findIndex((target) => target.seatKey === activeSeatKey);
  }, [activeSeatKey, blockerTargets]);

  const handleNextBlocker = () => {
    if (blockerTargets.length === 0) return;
    const nextIndex = activeBlockerIndex < 0 ? 0 : (activeBlockerIndex + 1) % blockerTargets.length;
    jumpToBlockerTarget(blockerTargets[nextIndex]!);
  };

  const handleSelectBlockerByKey = (seatKey: string) => {
    const target = blockerTargets.find((candidate) => candidate.seatKey === seatKey);
    if (target) jumpToBlockerTarget(target);
  };

  const handleDismissNotices = () => {
    const focused = activeSeatKey
      ? matrix.seats.find((seat) => seat.key === activeSeatKey)
      : undefined;
    if (focused) {
      const version = effectiveVersionsByKey.get(focused.key);
      patchCouncilScopeMemory(effectiveScopeKey, {
        passage: {
          seatId: focused.subagentId,
          seatIndex: focused.seatIndex,
          seatTitle: focused.title,
          metaFp: version?.metaFp ?? "",
          contentHash: version?.contentHash ?? null,
          hadReport: focused.reportState === "ready",
        },
      });
    } else if (scopeMemory?.passage) {
      patchCouncilScopeMemory(effectiveScopeKey, { passage: null });
    }
    onDismissExternalNotices?.();
  };

  const visibleSeatKeys = useMemo(() => {
    if (showAllSeats || matrix.seats.length <= SEAT_STRIP_CAP) {
      return matrix.seats.map((seat) => seat.key);
    }
    const seatBySubagentId = new Map(matrix.seats.map((seat) => [seat.subagentId, seat.key]));
    const prevVisibleKeys = (scopeMemory?.visibleSeatIds ?? [])
      .map((id) => seatBySubagentId.get(id))
      .filter((key): key is string => key !== undefined);
    return selectCappedCouncilSeatKeys(
      matrix.seats,
      SEAT_STRIP_CAP,
      activeSeatKey,
      prevVisibleKeys,
    );
  }, [activeSeatKey, matrix.seats, scopeMemory?.visibleSeatIds, showAllSeats]);

  const visibleSeats = useMemo(() => {
    const keySet = new Set(visibleSeatKeys);
    return matrix.seats.filter((seat) => keySet.has(seat.key));
  }, [matrix.seats, visibleSeatKeys]);

  const overviewMarks = useMemo<ReadonlyArray<CouncilOverviewMarkSeat>>(
    () =>
      matrix.seats.map((seat) => ({
        key: seat.key,
        seatIndex: seat.seatIndex,
        title: seat.title,
        kind: visualStateOfSeat(seat),
        selected: seat.key === activeSeatKey,
      })),
    [activeSeatKey, matrix.seats],
  );

  const blockerJumpItems = useMemo(
    () =>
      blockerTargets.map((target) => ({
        seatKey: target.seatKey,
        taskId: target.subagentId,
        seatIndex: target.seatIndex,
        seatTitle: target.seatTitle,
        findingLabel: target.findingLabel,
        selected: target.seatKey === activeSeatKey,
      })),
    [activeSeatKey, blockerTargets],
  );

  const failedCount = matrix.seats.filter((seat) => seat.exceptionKind === "failed").length;
  const approvalCount = matrix.seats.filter((seat) => seat.exceptionKind === "approval").length;

  const combinedNotices = useMemo(() => {
    const map = new Map<string, CouncilReportChangeNotice>();
    for (const notice of externalChangeNotices ?? []) {
      map.set(`${notice.kind}:${notice.seatId}`, notice);
    }
    for (const notice of reconciliation.notices) {
      map.set(`${notice.kind}:${notice.seatId}`, notice);
    }
    return [...map.values()];
  }, [externalChangeNotices, reconciliation.notices]);

  return (
    <section
      aria-label={
        viewMode === "observatory" ? t("Council observatory") : t("Council verdict matrix")
      }
      className="syn-council syn-topo-canvas"
      data-thread-id={threadId}
      data-council-view-mode={viewMode}
      data-council-scope-key={effectiveScopeKey ?? undefined}
    >
      <CouncilHeroHeader
        threadTitle={threadTitle}
        roundSummary={matrix.roundSummary}
        activeBlockerIndex={activeBlockerIndex}
        totalBlockerTargets={blockerTargets.length}
        onNextBlocker={handleNextBlocker}
      />

      {rounds && rounds.length >= 2 && onSelectRound ? (
        <CouncilRoundProgressionBar
          rounds={rounds}
          roundDelta={roundDelta}
          previousRoundNumber={previousRoundNumber}
          onSelectRound={onSelectRound}
          onSelectResolvedTopic={onSelectResolvedTopic}
        />
      ) : null}

      <CouncilOverviewBar
        marks={overviewMarks}
        blockers={blockerJumpItems}
        failedCount={failedCount}
        approvalCount={approvalCount}
        activeBlockerIndex={activeBlockerIndex}
        onNextBlocker={handleNextBlocker}
        onSelectBlocker={handleSelectBlockerByKey}
        showNextBlocker={false}
      />

      <CouncilChangeNotices notices={combinedNotices} onDismiss={handleDismissNotices} />

      {workingSetCollisions && workingSetCollisions.length > 0 ? (
        <div
          className="syn-council-overlaps"
          data-compare-working-set-collisions="true"
          aria-label={t("Working-set overlaps")}
        >
          <span className="syn-council-overlaps-label syn-council-mono">
            <AlertTriangle size={12} aria-hidden="true" />
            {t("Shared edits:")}
          </span>
          {workingSetCollisions.map((collision) => (
            <span
              key={collision.path}
              className="syn-council-overlap-chip"
              data-compare-collision-path={collision.path}
            >
              {collision.path} · {collision.seatTitles.join(", ")}
            </span>
          ))}
        </div>
      ) : null}

      {viewMode === "matrix" ? (
        <header className="syn-council-telemetry">
          <div
            className="syn-council-seat-strip"
            ref={stripRef}
            onScroll={(event) =>
              patchCouncilScopeMemory(effectiveScopeKey, {
                stripScrollLeft: event.currentTarget.scrollLeft,
              })
            }
          >
            {visibleSeats.map((seat) => (
              <SeatVerdictCard
                key={seat.key}
                seat={seat}
                input={inputsByKey.get(seat.key)}
                focused={seat.key === activeSeatKey}
                onInspectSeat={(agent) => {
                  selectCoordinate({
                    seatKey: seat.key,
                    topicKey: selectedRow?.topicKey ?? null,
                  });
                  onInspectSeat(agent);
                }}
              />
            ))}
            {matrix.seats.length > SEAT_STRIP_CAP ? (
              <button
                type="button"
                className="syn-council-ghost-btn syn-council-expand-btn"
                data-council-expand-seats="true"
                onClick={() => setShowAllSeats((prev) => !prev)}
              >
                {showAllSeats
                  ? t("Show exceptions & top {count}", { count: SEAT_STRIP_CAP })
                  : t("Show all {count} seats", { count: matrix.seats.length })}
              </button>
            ) : null}
          </div>
          {onSwitchToRawColumns ? (
            <button type="button" className="syn-council-ghost-btn" onClick={onSwitchToRawColumns}>
              <Columns2 size={ICON_SIZE} aria-hidden="true" />
              {t("Raw Columns")}
            </button>
          ) : null}
        </header>
      ) : null}

      <div
        className="syn-council-body"
        ref={bodyRef}
        onScroll={(event) =>
          patchCouncilScopeMemory(effectiveScopeKey, {
            bodyScrollTop: event.currentTarget.scrollTop,
          })
        }
      >
        {viewMode === "observatory" ? (
          <CouncilObservatory
            matrix={matrix}
            inputsByKey={inputsByKey}
            activeTopicKey={selectedRow?.topicKey ?? null}
            activeSeatKey={activeSeatKey}
            roundDelta={roundDelta}
            currentRoundNumber={currentRoundNumber}
            previousRoundNumber={previousRoundNumber}
            deskScrollRef={(el) => {
              evidenceScrollElRef.current = el;
            }}
            cardRefs={evidenceCardRefs}
            onDeskScroll={(scrollTop) =>
              patchCouncilScopeMemory(effectiveScopeKey, { evidenceScrollTop: scrollTop })
            }
            onSelectCoordinate={selectCoordinate}
            onInspectSeat={onInspectSeat}
            onOpenRawReport={onOpenRawReport}
          />
        ) : (
          <div className="syn-council-matrix-layout">
            <CompactFindingsMatrix
              matrix={matrix}
              visibleSeats={visibleSeats}
              selectedTopicKey={selectedRow?.topicKey ?? null}
              selectedSeatKey={activeSeatKey}
              roundDelta={roundDelta}
              scrollRef={(el) => {
                matrixScrollElRef.current = el;
              }}
              onScroll={(scrollTop) =>
                patchCouncilScopeMemory(effectiveScopeKey, {
                  matrixScrollTop: scrollTop,
                  matrixScrollLeft: matrixScrollElRef.current?.scrollLeft,
                })
              }
              onSelectCoordinate={selectCoordinate}
            />
            <CouncilReadingDesk
              row={selectedRow}
              seats={matrix.seats}
              inputsByKey={inputsByKey}
              focusedSeatKey={activeSeatKey}
              loneBlockerSeatKeys={loneBlockerSet}
              roundDelta={roundDelta}
              currentRoundNumber={currentRoundNumber}
              previousRoundNumber={previousRoundNumber}
              scrollRef={(el) => {
                evidenceScrollElRef.current = el;
              }}
              cardRefs={evidenceCardRefs}
              onScroll={(scrollTop) =>
                patchCouncilScopeMemory(effectiveScopeKey, { evidenceScrollTop: scrollTop })
              }
              onSelectSeat={(seat) =>
                selectCoordinate({
                  seatKey: seat.key,
                  topicKey: selectedRow?.topicKey ?? null,
                })
              }
              onInspectSeat={onInspectSeat}
              onOpenRawReport={onOpenRawReport}
            />
          </div>
        )}
      </div>
    </section>
  );
}

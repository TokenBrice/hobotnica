import type {
  WireDelegatedStructuredResult,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";

import type { Translator } from "../../i18n/index.ts";
import {
  extractMarkdownHeadings,
  parseCouncilVerdict,
  readCouncilReview,
  type CouncilDigestSeat,
  type MarkdownHeadingAnchor,
} from "../../state/councilCompareHelpers.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  getCouncilCacheGeneration,
  readCachedCouncilReport,
  resolveRecordedSeatIndex,
  writeCachedCouncilReport,
  type SeatResultVersion,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { describeAgentStatus, type AgentStatusDescription } from "../../state/subagentFormat.ts";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";

// A large matrix would otherwise fire one raw report fetch per seat on open.
export const MAX_REPORT_HYDRATIONS_IN_FLIGHT = 4;

export interface ResolvedCouncilSeat extends CouncilDigestSeat {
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
export type HydrationOutcome = "failed" | "empty";

export interface HydratedReport {
  readonly text: string | null;
  readonly textTruncated?: true;
  readonly review: CouncilDigestSeat["review"];
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly contentHash: string;
}

export function lacksWholeReport(entry: FleetAgentEntry): boolean {
  return entry.fullResult === null || entry.fullResultTruncated === true;
}

/** Whether the entry omits or cuts its report. App-owned runs also refetch for their structured result. */
export function omitsReport(entry: FleetAgentEntry, isTerminal: boolean): boolean {
  return (
    entry.turnItemId !== null &&
    (lacksWholeReport(entry) || (entry.origin === "app_owned" && isTerminal))
  );
}

export function hasReadableEvidence(seat: ResolvedCouncilSeat): boolean {
  return seat.hasFullReport || seat.markdown.trim().length > 0 || seat.review !== undefined;
}

export function isBlockingVerdict(verdict: {
  readonly kind: string;
  readonly blockersCount: number;
}): boolean {
  return verdict.kind === "block" || verdict.blockersCount > 0;
}

export function isProjectedBlockerEntry(entry: FleetAgentEntry): boolean {
  return (
    entry.structuredVerdict?.verdict === "block" ||
    (entry.structuredVerdict?.blockersCount ?? 0) > 0
  );
}

export function isProjectedBlocker({ entry }: ResolvedCouncilSeat): boolean {
  return isProjectedBlockerEntry(entry);
}

const metaFingerprints = new WeakMap<FleetAgentEntry, string>();

/** Hashes a seat's texts once per projected entry; unchanged entries keep their identity. */
export function metaFingerprintOf(entry: FleetAgentEntry): string {
  let fingerprint = metaFingerprints.get(entry);
  if (fingerprint === undefined) {
    fingerprint = computeSeatMetaFingerprint(entry);
    metaFingerprints.set(entry, fingerprint);
  }
  return fingerprint;
}

export function reportVersionKey(entry: FleetAgentEntry, metaFp: string): string {
  return JSON.stringify([entry.subagentId, entry.turnItemId, metaFp]);
}

export interface UseCouncilReportHydrationOptions {
  readonly threadId: string;
  readonly connectionState: CockpitRpcConnectionState;
  readonly getTurnItem: (
    threadId: string,
    itemId: string,
  ) => Promise<{
    readonly item: WireOrchestrationV2TurnItem | null;
    readonly structuredResult?: WireDelegatedStructuredResult | undefined;
  }>;
  readonly allAgents: ReadonlyArray<FleetAgentEntry>;
  readonly childShells: ReadonlyArray<WireOrchestrationV2ThreadShell | null>;
  readonly candidateEntries: ReadonlyArray<FleetAgentEntry>;
  readonly previousRoundAgents: ReadonlyArray<FleetAgentEntry>;
  readonly effectiveOpenKeys: ReadonlyArray<string>;
  readonly isAnalyticalView: boolean;
  readonly focusedSubagentId: string | null;
  readonly fleetT: Translator;
  readonly retryHydrationJumpRef: RefObject<((seatId: string) => void) | null>;
}

export interface UseCouncilReportHydrationResult {
  readonly seats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly previousRoundSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly openSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly hydratedSeats: ReadonlyArray<ResolvedCouncilSeat>;
  readonly hydrationOutcomes: Readonly<Record<string, HydrationOutcome>>;
  readonly failedReportCount: number;
  readonly isSeatHydrationPending: (seat: ResolvedCouncilSeat) => boolean;
  readonly retryFailedReports: () => void;
}

export function useCouncilReportHydration({
  threadId,
  connectionState,
  getTurnItem,
  allAgents,
  childShells,
  candidateEntries,
  previousRoundAgents,
  effectiveOpenKeys,
  isAnalyticalView,
  focusedSubagentId,
  fleetT,
  retryHydrationJumpRef,
}: UseCouncilReportHydrationOptions): UseCouncilReportHydrationResult {
  const [hydratedReports, setHydratedReports] = useState<Readonly<Record<string, HydratedReport>>>(
    {},
  );
  const [hydrationOutcomes, setHydrationOutcomes] = useState<
    Readonly<Record<string, HydrationOutcome>>
  >({});

  const mountedRef = useRef(true);
  const inFlightHydrationIdsRef = useRef<Map<string, symbol>>(new Map());
  const emptyHydrationIdsRef = useRef<Map<string, boolean>>(new Map());
  const completedHydrationIdsRef = useRef<Set<string>>(new Set());
  const failedHydrationIdsRef = useRef<Set<string>>(new Set());
  const prevConnectionStateRef = useRef(connectionState);
  const latestSeatsRef = useRef<ReadonlyArray<ResolvedCouncilSeat>>([]);
  const liveReportKeysRef = useRef<ReadonlySet<string>>(new Set());
  const hydrationQueueRef = useRef<ReadonlyArray<ResolvedCouncilSeat>>([]);
  const drainHydrationRef = useRef<(() => void) | null>(null);

  const childShellByEntry = useMemo(
    () => new Map(allAgents.map((agent, index) => [agent, childShells[index]])),
    [allAgents, childShells],
  );

  const resolveCouncilSeat = useCallback(
    (entry: FleetAgentEntry): ResolvedCouncilSeat => {
      const metaFp = metaFingerprintOf(entry);
      const status = describeAgentStatus(entry, childShellByEntry.get(entry), fleetT);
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
    [childShellByEntry, fleetT, hydratedReports, threadId],
  );

  const seats = useMemo<ReadonlyArray<ResolvedCouncilSeat>>(
    () => candidateEntries.map(resolveCouncilSeat),
    [candidateEntries, resolveCouncilSeat],
  );

  const previousRoundSeats = useMemo<ReadonlyArray<ResolvedCouncilSeat>>(
    () => previousRoundAgents.map(resolveCouncilSeat),
    [previousRoundAgents, resolveCouncilSeat],
  );

  const openSeats = useMemo(
    () =>
      effectiveOpenKeys
        .map((key) => seats.find((seat) => seat.entry.key === key))
        .filter((seat): seat is ResolvedCouncilSeat => seat !== undefined),
    [effectiveOpenKeys, seats],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- retire pending fetches before a different owner can commit
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  // Observatory and Matrix read every seat's report and structured result; raw columns hydrate only open columns.
  // Open columns and projected blockers queue first, followed by prior-round seats for R1->R2 deltas without starving current seats.
  const hydratedSeats = useMemo(() => {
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
  }, [focusedSubagentId, isAnalyticalView, openSeats, previousRoundSeats, seats]);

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
                  (candidate) =>
                    candidate.entry.turnItemId === itemId && candidate.status.isTerminal,
                );
                if (terminalSeat) hydrate(terminalSeat);
              }
              retryHydrationJumpRef.current?.(entry.subagentId);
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
              retryHydrationJumpRef.current?.(entry.subagentId);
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
      for (const seat of queue) {
        if (inFlightHydrationIdsRef.current.size >= MAX_REPORT_HYDRATIONS_IN_FLIGHT) break;
        hydrate(seat);
      }
    };
    drainHydrationRef.current = drain;
    drain(hydratedSeats);
  }, [
    connectionState,
    getTurnItem,
    hydratedSeats,
    isSeatHydrationPending,
    retryFailedReports,
    retryHydrationJumpRef,
    threadId,
  ]);

  const failedReportCount = hydratedSeats.filter(
    ({ fetchKey }) => fetchKey !== null && hydrationOutcomes[fetchKey] === "failed",
  ).length;

  return {
    seats,
    previousRoundSeats,
    openSeats,
    hydratedSeats,
    hydrationOutcomes,
    failedReportCount,
    isSeatHydrationPending,
    retryFailedReports,
  };
}

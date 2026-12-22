import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";

import type { Translator } from "../i18n/index.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import type { CouncilDigestSeat } from "./councilCompareHelpers.ts";
import { clearParsedCouncilReports } from "./councilReport.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { nonEmptyString } from "./valueHelpers.ts";

const MAX_CACHED_COUNCIL_REPORTS = 96;
const MAX_CACHED_COUNCIL_REPORT_CHARS = 2_000_000;
const MAX_CACHED_COUNCIL_SCOPES = 32;

export interface SeatResultVersion {
  readonly metaFp: string;
  readonly contentHash: string | null;
}

export interface CachedCouncilReport {
  readonly turnItemId: string;
  readonly metaFp: string;
  readonly contentHash: string;
  readonly charSize: number;
  readonly text: string | null;
  /** `text` is still a prefix: the report exceeds even the on-demand transport cap. */
  readonly textTruncated?: true;
  readonly review: CouncilDigestSeat["review"];
  readonly structuredResult: WireDelegatedStructuredResult | null;
}

export interface SavedCouncilPassage {
  readonly seatId: string;
  readonly seatIndex: number | null;
  readonly seatTitle: string;
  readonly metaFp: string;
  readonly contentHash: string | null;
  readonly hadReport: boolean;
  readonly headingId?: string | undefined;
  readonly headingKey?: string | undefined;
}

export type CouncilViewMode = "observatory" | "matrix" | "columns";
export type CouncilSignalFilter = "signal" | "all";

export interface CouncilScopeMemory {
  readonly viewMode?: CouncilViewMode | undefined;
  readonly signalFilter?: CouncilSignalFilter | undefined;
  readonly showSilentSeats?: boolean | undefined;
  readonly topicKey?: string | null | undefined;
  readonly seatKey?: string | null | undefined;
  readonly passage?: SavedCouncilPassage | null | undefined;
  readonly openColumnSeatIds?: ReadonlyArray<string> | undefined;
  readonly visibleSeatIds?: ReadonlyArray<string> | undefined;
  readonly activeSyncHeadingKey?: string | null | undefined;
  readonly focusedHeadingBySeatId?:
    | Readonly<Record<string, { readonly id: string; readonly normalizedKey: string }>>
    | undefined;
  readonly bodyScrollTop?: number | undefined;
  readonly matrixScrollLeft?: number | undefined;
  readonly stripScrollLeft?: number | undefined;
  readonly matrixScrollTop?: number | undefined;
  readonly evidenceScrollTop?: number | undefined;
  readonly columnScrollTopBySeatId?: Readonly<Record<string, number>> | undefined;
}

export interface CouncilScopeResolution {
  readonly key: string;
  readonly kind: "wave" | "pinned";
  readonly threadId: string;
  readonly waveId: string | null;
  readonly taskIds: ReadonlyArray<string>;
}

export interface CouncilReportChangeNotice {
  readonly kind: "changed" | "missing";
  readonly seatId: string;
  readonly seatIndex: number | null;
  readonly seatTitle: string;
}

/** Recorded seat index verbatim (including 0); returns null for unnumbered legacy seats. */
export function resolveRecordedSeatIndex(agent: Pick<FleetAgentEntry, "seatIndex">): number | null {
  return typeof agent.seatIndex === "number" &&
    Number.isSafeInteger(agent.seatIndex) &&
    agent.seatIndex >= 0
    ? agent.seatIndex
    : null;
}

export function formatSeatIdentityBadge(seatIndex: number | null, t: Translator): string | null {
  return seatIndex === null ? null : t("Seat {index}", { index: seatIndex });
}

export function formatSeatDisplayLabel(
  seatIndex: number | null,
  title: string,
  t: Translator,
): string {
  if (seatIndex === null) return title;
  const badge = t("Seat {index}", { index: seatIndex });
  const trimmed = title.trim();
  if (
    trimmed.startsWith(`${badge} `) ||
    trimmed === badge ||
    trimmed.startsWith(`Seat ${seatIndex}`) ||
    trimmed.startsWith(`#${seatIndex} `) ||
    trimmed === `#${seatIndex}`
  ) {
    return title;
  }
  return `${badge} · ${title}`;
}

/** Fast deterministic FNV-1a 32-bit hash for fingerprinting without storing raw report text. */
function hashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${input.length}`;
}

export function computeSeatMetaFingerprint(agent: FleetAgentEntry): string {
  const verdict = agent.structuredVerdict;
  const verdictPart =
    verdict === undefined
      ? ""
      : [
          verdict.verdict,
          verdict.blockersCount ?? "",
          verdict.majorsCount ?? "",
          verdict.minorsCount ?? "",
          verdict.summary ? hashString(verdict.summary) : "",
        ].join(",");
  return JSON.stringify([
    agent.runId ?? "",
    agent.turnItemId ?? "",
    agent.status,
    agent.completedAtMs ?? "",
    agent.turnItemSettled ? "1" : "0",
    verdictPart,
    agent.resultPreview ? hashString(agent.resultPreview) : "",
    agent.fullResult ? hashString(agent.fullResult) : "",
  ]);
}

export function computeReportContentHash(
  text: string | null,
  review: CouncilDigestSeat["review"],
  structuredResult: WireDelegatedStructuredResult | null,
): string {
  const textPart = text ? hashString(text) : "";
  const reviewPart = review
    ? hashString(
        JSON.stringify({
          v: review.verdict,
          s: review.summary,
          f: review.findings,
        }),
      )
    : "";
  const structuredPart = structuredResult
    ? hashString(
        JSON.stringify({
          st: structuredResult.status,
          r: structuredResult.sourceRunId,
          v: structuredResult.status === "accepted" ? structuredResult.value : null,
        }),
      )
    : "";
  return `${textPart}|${reviewPart}|${structuredPart}`;
}

function estimateReportCharSize(
  text: string | null,
  review: CouncilDigestSeat["review"],
  structuredResult: WireDelegatedStructuredResult | null,
): number {
  let size = text?.length ?? 0;
  if (review?.summary) size += review.summary.length;
  if (review?.findings) {
    for (const finding of review.findings) {
      size += finding.issue.length + (finding.source?.length ?? 0) + (finding.fix?.length ?? 0);
    }
  }
  if (structuredResult?.status === "accepted") {
    try {
      size += JSON.stringify(structuredResult.value)?.length ?? 0;
    } catch {
      size += 1024;
    }
  }
  return Math.max(1, size);
}

export function isSeatResultSuperseded(
  saved: Pick<SeatResultVersion, "metaFp" | "contentHash">,
  current: SeatResultVersion,
): boolean {
  if (saved.metaFp !== current.metaFp) return true;
  if (
    saved.contentHash !== null &&
    current.contentHash !== null &&
    saved.contentHash !== current.contentHash
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves the durable Council continuity key for a thread:
 * - Single whole wave -> `wave:<threadId>:<waveId>`
 * - Multi-wave or explicit partial/pinned set -> `seats:<threadId>:<sorted unique task IDs>`
 * Returns null while explicit seat keys are still hydrating so the scope never flips mid-load.
 */
export function resolveCouncilScopeKey(input: {
  readonly threadId: string;
  readonly candidateEntries: ReadonlyArray<FleetAgentEntry>;
  readonly allAgents?: ReadonlyArray<FleetAgentEntry> | undefined;
  readonly unresolvedSeatKeys?: ReadonlyArray<string> | undefined;
  readonly isHydrating?: boolean | undefined;
  readonly originalWaveId?: string | null | undefined;
}): CouncilScopeResolution | null {
  const { threadId, candidateEntries, allAgents, unresolvedSeatKeys = [], isHydrating } = input;
  if (candidateEntries.length === 0 || isHydrating === true) return null;

  const taskIds = [
    ...new Set([
      ...candidateEntries.map((entry) => entry.subagentId),
      ...unresolvedSeatKeys.filter((key) => nonEmptyString(key) !== null),
    ]),
  ].toSorted();

  const waveIds = new Set(candidateEntries.map((entry) => entry.waveId));
  if (
    input.originalWaveId !== null &&
    (input.originalWaveId !== undefined || (waveIds.size === 1 && unresolvedSeatKeys.length === 0))
  ) {
    const waveId = input.originalWaveId ?? candidateEntries[0]!.waveId;
    const isPartialSubset =
      allAgents !== undefined &&
      allAgents.filter((agent) => agent.waveId === waveId).length > candidateEntries.length;
    if (input.originalWaveId !== undefined || !isPartialSubset) {
      return {
        key: `wave:${encodeURIComponent(threadId)}:${encodeURIComponent(waveId)}`,
        kind: "wave",
        threadId,
        waveId,
        taskIds,
      };
    }
  }

  return {
    key: `seats:${encodeURIComponent(threadId)}:${taskIds.map(encodeURIComponent).join("|")}`,
    kind: "pinned",
    threadId,
    waveId: null,
    taskIds,
  };
}

// Bounded in-memory caches: never written to web storage and cleared on auth/session reset.
const reportCache = new Map<string, CachedCouncilReport>();
const scopeCache = new Map<string, CouncilScopeMemory>();
const scopeListeners = new Set<() => void>();
let totalReportChars = 0;
let cacheGeneration = 0;
let lifecycleSubscribed = false;

function emitScopeChange(): void {
  for (const listener of scopeListeners) listener();
}

export function subscribeCouncilScopeMemory(listener: () => void): () => void {
  attachStoreLifecycle();
  scopeListeners.add(listener);
  return () => {
    scopeListeners.delete(listener);
  };
}

function resetCouncilSessionCache(): void {
  reportCache.clear();
  scopeCache.clear();
  clearParsedCouncilReports();
  totalReportChars = 0;
  cacheGeneration += 1;
  emitScopeChange();
}

export function resetCouncilSessionCacheForTest(): void {
  reportCache.clear();
  scopeCache.clear();
  clearParsedCouncilReports();
  totalReportChars = 0;
  cacheGeneration += 1;
  scopeListeners.clear();
}

function attachStoreLifecycle(): void {
  if (lifecycleSubscribed) return;
  lifecycleSubscribed = true;
  useCockpitStore.subscribe((state, prev) => {
    const authDropped =
      (state.authStatus === "unauthenticated" && prev.authStatus !== "unauthenticated") ||
      (prev.authStatus === "authenticated" && state.authStatus !== "authenticated");
    const sessionChanged =
      state.session !== prev.session && (prev.session !== null || state.session === null);
    const storeReset =
      state.authStatus === "unknown" &&
      state.connectionState === "idle" &&
      state.session === null &&
      state.activeThreadId === null &&
      state.rootThreadsById !== prev.rootThreadsById &&
      Object.keys(state.rootThreadsById).length === 0 &&
      state.subagentTelemetryByKey !== prev.subagentTelemetryByKey &&
      Object.keys(state.subagentTelemetryByKey).length === 0;
    if (authDropped || sessionChanged || storeReset) {
      resetCouncilSessionCache();
    }
  });
}

function reportCacheKey(threadId: string, subagentId: string): string {
  return JSON.stringify([threadId, subagentId]);
}

export function getCouncilCacheGeneration(): number {
  attachStoreLifecycle();
  return cacheGeneration;
}

/**
 * Reads a cached report for one seat only if its turnItemId and metadata fingerprint still match.
 * A mismatched entry is retired immediately so superseded results never reappear.
 */
export function readCachedCouncilReport(
  threadId: string,
  subagentId: string,
  turnItemId: string,
  metaFp: string,
): CachedCouncilReport | null {
  attachStoreLifecycle();
  const key = reportCacheKey(threadId, subagentId);
  const existing = reportCache.get(key);
  if (existing === undefined) return null;
  if (existing.turnItemId !== turnItemId || existing.metaFp !== metaFp) {
    reportCache.delete(key);
    totalReportChars = Math.max(0, totalReportChars - existing.charSize);
    return null;
  }
  // Refresh LRU order.
  reportCache.delete(key);
  reportCache.set(key, existing);
  return existing;
}

export function writeCachedCouncilReport(
  threadId: string,
  subagentId: string,
  entry: Omit<CachedCouncilReport, "contentHash" | "charSize">,
  expectedGeneration?: number,
): CachedCouncilReport | null {
  attachStoreLifecycle();
  if (expectedGeneration !== undefined && expectedGeneration !== cacheGeneration) {
    return null;
  }
  const key = reportCacheKey(threadId, subagentId);
  const previous = reportCache.get(key);
  if (previous !== undefined) {
    reportCache.delete(key);
    totalReportChars = Math.max(0, totalReportChars - previous.charSize);
  }
  const charSize = estimateReportCharSize(entry.text, entry.review, entry.structuredResult);
  if (charSize > MAX_CACHED_COUNCIL_REPORT_CHARS) {
    return null;
  }
  const record: CachedCouncilReport = {
    ...entry,
    contentHash: computeReportContentHash(entry.text, entry.review, entry.structuredResult),
    charSize,
  };
  reportCache.set(key, record);
  totalReportChars += charSize;
  while (
    reportCache.size > MAX_CACHED_COUNCIL_REPORTS ||
    totalReportChars > MAX_CACHED_COUNCIL_REPORT_CHARS
  ) {
    const oldestKey = reportCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    const evicted = reportCache.get(oldestKey);
    reportCache.delete(oldestKey);
    if (evicted !== undefined) {
      totalReportChars = Math.max(0, totalReportChars - evicted.charSize);
    }
  }
  return record;
}

export function readCouncilScopeMemory(scopeKey: string | null): CouncilScopeMemory | null {
  attachStoreLifecycle();
  if (scopeKey === null) return null;
  return scopeCache.get(scopeKey) ?? null;
}

export function patchCouncilScopeMemory(
  scopeKey: string | null,
  patch: Partial<CouncilScopeMemory>,
): void {
  attachStoreLifecycle();
  if (scopeKey === null) return;
  const existing = scopeCache.get(scopeKey) ?? {};
  const next: CouncilScopeMemory = { ...existing, ...patch };
  scopeCache.delete(scopeKey);
  scopeCache.set(scopeKey, next);
  while (scopeCache.size > MAX_CACHED_COUNCIL_SCOPES) {
    const oldestKey = scopeCache.keys().next().value;
    if (oldestKey === undefined) break;
    scopeCache.delete(oldestKey);
  }
  emitScopeChange();
}

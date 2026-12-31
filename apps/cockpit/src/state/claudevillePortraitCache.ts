import { sanitizeProjectSlug } from "@hobotnica/shared/path";
import { useEffect, useSyncExternalStore } from "react";

import { registerClaudeVillePortraitRefresh } from "./claudevillePortraitRefresh.ts";
import { createExternalStoreCache } from "./externalStoreCache.ts";
import { registerSessionTeardown } from "./store/sessionTeardown.ts";

const CLAUDEVILLE_PORTRAIT_MOODS = ["working", "reviewing", "blocked", "paused", "done"] as const;
export type ClaudeVillePortraitMood = (typeof CLAUDEVILLE_PORTRAIT_MOODS)[number];

export function isClaudeVillePortraitMood(value: unknown): value is ClaudeVillePortraitMood {
  return (
    typeof value === "string" &&
    (CLAUDEVILLE_PORTRAIT_MOODS as ReadonlyArray<string>).includes(value)
  );
}

const CLAUDEVILLE_CHIEF_OF_STAFF_SCOPES = ["project", "global"] as const;
export type ClaudeVilleChiefOfStaffScope = (typeof CLAUDEVILLE_CHIEF_OF_STAFF_SCOPES)[number];

export function isClaudeVilleChiefOfStaffScope(
  value: unknown,
): value is ClaudeVilleChiefOfStaffScope {
  return (
    typeof value === "string" &&
    (CLAUDEVILLE_CHIEF_OF_STAFF_SCOPES as ReadonlyArray<string>).includes(value)
  );
}

export interface ClaudeVillePortraitStatus {
  readonly available: boolean;
  readonly assetVersion: string | null;
  readonly checked: boolean;
  readonly statusEpoch: number;
}

export interface ClaudeVillePortraitUrlParams {
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly chiefOfStaffScope?: ClaudeVilleChiefOfStaffScope | null | undefined;
  readonly project?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly nativeSessionId?: string | null | undefined;
  readonly subagentId?: string | null | undefined;
  readonly mood?: ClaudeVillePortraitMood | null | undefined;
  readonly size?: 32 | 64 | undefined;
  readonly assetVersion?: string | null | undefined;
  readonly revision?: string | null | undefined;
}

export interface RefreshClaudeVillePortraitStatusOptions {
  readonly force?: boolean | undefined;
}

export interface ResetClaudeVillePortraitCacheOptions {
  readonly keepPersisted?: boolean | undefined;
}

interface ParsedPortraitStatus {
  readonly available: boolean;
  readonly assetVersion: string | null;
  readonly checked: boolean;
}

interface FetchPortraitStatusOptions {
  readonly bypassCache: boolean;
  readonly forceServer: boolean;
  readonly forceEpochBump: boolean;
}

export const CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY = "hobotnica:claudeville:portraitAvailable";

const STATUS_TTL_MS = 60_000;
const VISIBILITY_REPROBE_THROTTLE_MS = 15_000;
const ERROR_REFRESH_DEBOUNCE_MS = 500;
const ERROR_REFRESH_COOLDOWN_MS = 1_000;

const INITIAL_UNAVAILABLE_STATUS: ClaudeVillePortraitStatus = {
  available: false,
  assetVersion: null,
  checked: false,
  statusEpoch: 0,
};

const UNAVAILABLE_CHECKED_BASE: ParsedPortraitStatus = {
  available: false,
  assetVersion: null,
  checked: true,
};

function readPersistedPortraitAvailable(): boolean {
  try {
    return globalThis.localStorage?.getItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writePersistedPortraitAvailable(available: boolean): void {
  try {
    globalThis.localStorage?.setItem(
      CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY,
      available ? "1" : "0",
    );
  } catch {
    // Ignore storage quota or security errors in restricted browser contexts.
  }
}

function clearPersistedPortraitAvailable(): void {
  try {
    globalThis.localStorage?.removeItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or security errors in restricted browser contexts.
  }
}

function createInitialStatus(): ClaudeVillePortraitStatus {
  const persistedAvailable = readPersistedPortraitAvailable();
  if (!persistedAvailable) {
    return INITIAL_UNAVAILABLE_STATUS;
  }
  return {
    available: true,
    assetVersion: null,
    checked: false,
    statusEpoch: 0,
  };
}

let currentStatus: ClaudeVillePortraitStatus = createInitialStatus();
let lastCheckedAtMs = 0;
let inFlightPromise: Promise<ClaudeVillePortraitStatus> | null = null;
let cacheEpoch = 0;
let requestSeq = 0;
let enabledSubscriberCount = 0;
let visibilityListenerAttached = false;
let errorRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let lastErrorRefreshAtMs = 0;
const { subscribe, notify: notifyListeners } = createExternalStoreCache();
const healthyReprobeListeners = new Set<() => void>();

export function subscribeClaudeVillePortraitHealthyReprobe(listener: () => void): () => void {
  healthyReprobeListeners.add(listener);
  return () => {
    healthyReprobeListeners.delete(listener);
  };
}

function getSnapshot(): ClaudeVillePortraitStatus {
  return currentStatus;
}

function getServerSnapshot(): ClaudeVillePortraitStatus {
  return INITIAL_UNAVAILABLE_STATUS;
}

function statusEquals(left: ClaudeVillePortraitStatus, right: ClaudeVillePortraitStatus): boolean {
  return (
    left.available === right.available &&
    left.assetVersion === right.assetVersion &&
    left.checked === right.checked &&
    left.statusEpoch === right.statusEpoch
  );
}

function commitStatus(
  nextBase: ParsedPortraitStatus,
  forceEpochBump: boolean,
): ClaudeVillePortraitStatus {
  lastCheckedAtMs = Date.now();
  if (nextBase.checked) {
    writePersistedPortraitAvailable(nextBase.available);
  }
  const transitionedToAvailable = !currentStatus.available && nextBase.available;
  const assetVersionChanged =
    nextBase.available &&
    currentStatus.available &&
    currentStatus.assetVersion !== nextBase.assetVersion;
  const nextEpoch =
    transitionedToAvailable || assetVersionChanged || (forceEpochBump && nextBase.available)
      ? currentStatus.statusEpoch + 1
      : currentStatus.statusEpoch;
  const next: ClaudeVillePortraitStatus = {
    available: nextBase.available,
    assetVersion: nextBase.assetVersion,
    checked: nextBase.checked,
    statusEpoch: nextEpoch,
  };
  if (!statusEquals(currentStatus, next)) {
    currentStatus = next;
    notifyListeners();
  }
  return currentStatus;
}

function parseStatusPayload(payload: unknown): ParsedPortraitStatus {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return UNAVAILABLE_CHECKED_BASE;
  }
  const record = payload as Readonly<Record<string, unknown>>;
  const available = record.available === true;
  const assetVersion =
    typeof record.assetVersion === "string" && record.assetVersion.trim().length > 0
      ? record.assetVersion.trim()
      : null;
  if (!available) {
    return UNAVAILABLE_CHECKED_BASE;
  }
  return {
    available: true,
    assetVersion,
    checked: true,
  };
}

function fetchPortraitStatus(
  options: FetchPortraitStatusOptions,
): Promise<ClaudeVillePortraitStatus> {
  const now = Date.now();
  if (!options.bypassCache) {
    if (inFlightPromise !== null) {
      return inFlightPromise;
    }
    if (currentStatus.checked && now - lastCheckedAtMs < STATUS_TTL_MS) {
      return Promise.resolve(currentStatus);
    }
  }

  const epochAtStart = cacheEpoch;
  const seqAtStart = ++requestSeq;
  const url = options.forceServer ? "/api/claudeville/status?force=1" : "/api/claudeville/status";

  const task = (async (): Promise<ClaudeVillePortraitStatus> => {
    if (typeof globalThis.fetch !== "function") {
      return epochAtStart === cacheEpoch && seqAtStart === requestSeq
        ? commitStatus(UNAVAILABLE_CHECKED_BASE, options.forceEpochBump)
        : currentStatus;
    }
    try {
      const response = await globalThis.fetch(url, {
        credentials: "same-origin",
      });
      if (epochAtStart !== cacheEpoch || seqAtStart !== requestSeq) {
        return currentStatus;
      }
      if (!response.ok) {
        return commitStatus(UNAVAILABLE_CHECKED_BASE, options.forceEpochBump);
      }
      const payload = (await response.json()) as unknown;
      if (epochAtStart !== cacheEpoch || seqAtStart !== requestSeq) {
        return currentStatus;
      }
      return commitStatus(parseStatusPayload(payload), options.forceEpochBump);
    } catch {
      if (epochAtStart !== cacheEpoch || seqAtStart !== requestSeq) {
        return currentStatus;
      }
      return commitStatus(UNAVAILABLE_CHECKED_BASE, options.forceEpochBump);
    }
  })().finally(() => {
    if (inFlightPromise === task) {
      inFlightPromise = null;
    }
  });

  inFlightPromise = task;
  return task;
}

function handleVisibilityChange(): void {
  if (enabledSubscriberCount <= 0) return;
  if (globalThis.document?.visibilityState !== "visible") return;
  if (inFlightPromise !== null) return;
  const now = Date.now();
  if (!currentStatus.available) {
    void fetchPortraitStatus({
      bypassCache: true,
      forceServer: true,
      forceEpochBump: false,
    });
    return;
  }
  if (now - lastCheckedAtMs >= VISIBILITY_REPROBE_THROTTLE_MS) {
    void fetchPortraitStatus({
      bypassCache: true,
      forceServer: false,
      forceEpochBump: false,
    });
  }
}

function attachVisibilityListenerIfNeeded(): void {
  if (visibilityListenerAttached || enabledSubscriberCount <= 0) return;
  if (typeof globalThis.document?.addEventListener !== "function") return;
  globalThis.document.addEventListener("visibilitychange", handleVisibilityChange);
  visibilityListenerAttached = true;
}

function detachVisibilityListenerIfNeeded(): void {
  if (!visibilityListenerAttached || enabledSubscriberCount > 0) return;
  if (typeof globalThis.document?.removeEventListener === "function") {
    globalThis.document.removeEventListener("visibilitychange", handleVisibilityChange);
  }
  visibilityListenerAttached = false;
}

function cancelErrorRefresh(): void {
  if (errorRefreshTimer !== null) clearTimeout(errorRefreshTimer);
  errorRefreshTimer = null;
}

export function useClaudeVillePortraitStatus(enabled?: boolean): ClaudeVillePortraitStatus {
  const status = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- triggers a single lazy status fetch and attaches document visibility re-probe while portrait subscribers are mounted
  useEffect(() => {
    if (enabled === false) return;
    enabledSubscriberCount += 1;
    attachVisibilityListenerIfNeeded();
    void fetchPortraitStatus({
      bypassCache: false,
      forceServer: false,
      forceEpochBump: false,
    });
    return () => {
      enabledSubscriberCount = Math.max(0, enabledSubscriberCount - 1);
      if (enabledSubscriberCount === 0) cancelErrorRefresh();
      detachVisibilityListenerIfNeeded();
    };
  }, [enabled]);

  if (enabled === false && !status.checked && status.available) {
    return INITIAL_UNAVAILABLE_STATUS;
  }
  return status;
}

export function refreshClaudeVillePortraitStatus(
  options?: RefreshClaudeVillePortraitStatusOptions,
): Promise<ClaudeVillePortraitStatus> {
  const force = options?.force === true;
  return fetchPortraitStatus({
    bypassCache: true,
    forceServer: force,
    forceEpochBump: force,
  });
}

registerClaudeVillePortraitRefresh(refreshClaudeVillePortraitStatus);

export function notifyClaudeVillePortraitLoadError(): void {
  // An image can still fail after the last portrait unmounted or portraits were turned off.
  if (enabledSubscriberCount <= 0) return;
  if (!currentStatus.available || errorRefreshTimer !== null) return;
  const now = Date.now();
  const waitMs = Math.max(
    ERROR_REFRESH_DEBOUNCE_MS,
    lastErrorRefreshAtMs + ERROR_REFRESH_COOLDOWN_MS - now,
  );
  errorRefreshTimer = setTimeout(() => {
    errorRefreshTimer = null;
    if (enabledSubscriberCount <= 0 || !currentStatus.available) return;
    lastErrorRefreshAtMs = Date.now();
    const epochBefore = cacheEpoch;
    void fetchPortraitStatus({
      bypassCache: true,
      forceServer: true,
      forceEpochBump: false,
    }).then((status) => {
      if (epochBefore !== cacheEpoch || !status.available || enabledSubscriberCount <= 0) return;
      for (const listener of Array.from(healthyReprobeListeners)) {
        listener();
      }
    });
  }, waitMs);
}

/** Produces a compact opaque token so provider-binding swaps revalidate without leaking internal IDs. */
function hashOpaqueRevision(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function appendParam(params: URLSearchParams, key: string, value: string | null | undefined): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length > 0) {
    params.set(key, trimmed);
  }
}

export function buildClaudeVillePortraitUrl(params: ClaudeVillePortraitUrlParams): string {
  const search = new URLSearchParams();
  appendParam(search, "provider", params.provider);
  appendParam(search, "model", params.model);
  appendParam(search, "effort", params.effort);
  if (isClaudeVilleChiefOfStaffScope(params.chiefOfStaffScope)) {
    search.set("chiefOfStaffScope", params.chiefOfStaffScope);
  }
  const projectSlug = sanitizeProjectSlug(params.project);
  if (projectSlug !== undefined) {
    search.set("project", projectSlug);
  }
  appendParam(search, "threadId", params.threadId);
  appendParam(search, "nativeSessionId", params.nativeSessionId);
  appendParam(search, "subagentId", params.subagentId);
  if (isClaudeVillePortraitMood(params.mood)) {
    search.set("mood", params.mood);
  }
  if (params.size === 32 || params.size === 64) {
    search.set("size", String(params.size));
  }
  appendParam(search, "v", params.assetVersion);
  if (typeof params.revision === "string") {
    const trimmedRevision = params.revision.trim();
    if (trimmedRevision.length > 0) {
      search.set("r", hashOpaqueRevision(trimmedRevision));
    }
  }
  const query = search.toString();
  return query.length > 0 ? `/api/claudeville/portrait?${query}` : "/api/claudeville/portrait";
}

/** Drops probes the ended session started, so the next one checks again on its first portrait. */
function forgetPortraitProbes(): void {
  cacheEpoch += 1;
  requestSeq += 1;
  inFlightPromise = null;
  lastCheckedAtMs = 0;
  lastErrorRefreshAtMs = 0;
  cancelErrorRefresh();
}

registerSessionTeardown(forgetPortraitProbes);

export function resetClaudeVillePortraitCacheForTest(
  options?: ResetClaudeVillePortraitCacheOptions,
): void {
  forgetPortraitProbes();
  healthyReprobeListeners.clear();
  enabledSubscriberCount = 0;
  if (visibilityListenerAttached) {
    if (typeof globalThis.document?.removeEventListener === "function") {
      globalThis.document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    visibilityListenerAttached = false;
  }
  if (options?.keepPersisted === true) {
    currentStatus = createInitialStatus();
  } else {
    clearPersistedPortraitAvailable();
    currentStatus = INITIAL_UNAVAILABLE_STATUS;
  }
  notifyListeners();
}

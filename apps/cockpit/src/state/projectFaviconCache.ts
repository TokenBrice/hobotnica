import type { WireOrchestrationProjectShell } from "@hobotnica/contracts/cockpitWireTypes";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@hobotnica/shared/wireConstants";
import { useEffect, useSyncExternalStore } from "react";

import { useCockpitStore } from "./cockpitStore.ts";
import { createExternalStoreCache } from "./externalStoreCache.ts";

export type ProjectFaviconStatus = "idle" | "loading" | "ready" | "missing";

export interface ProjectFaviconEntry {
  readonly status: ProjectFaviconStatus;
  readonly url: string | null;
  readonly expiresAtMs: number;
}

export type ProjectFaviconTarget = Pick<
  WireOrchestrationProjectShell,
  "workspaceRoot" | "faviconPath" | "projectIcon"
>;

interface QueueJob {
  readonly key: string;
  readonly cwd: string;
  readonly faviconPath: string | null;
}

export interface ProjectFaviconState {
  readonly url: string | null;
  readonly revision: number;
  readonly missing: boolean;
}

const SESSION_STORAGE_KEY = "hobotnica.cockpit.v1.projectFavicons";
const ASSET_URL_PATTERN =
  /^\/api\/assets\/(?!\.{1,2}\/)[\w.-]+\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s]+$/u;
const MAX_ASSET_URL_LENGTH = 4096;
const MAX_CONCURRENT_MINTS = 6;
const SESSION_MIN_TTL_MS = 60_000;
const PROACTIVE_REFRESH_BUFFER_MS = 5 * 60_000;
const MISSING_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_ASSET_TTL_MS = 60 * 60_000;
const ERROR_RETRY_COOLDOWN_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_SESSION_ENTRIES = 128;

const IDLE_ENTRY: ProjectFaviconEntry = {
  status: "idle",
  url: null,
  expiresAtMs: 0,
};

const EMPTY_FAVICON_STATE: ProjectFaviconState = {
  url: null,
  revision: 0,
  missing: false,
};

const MISSING_FAVICON_STATE: ProjectFaviconState = {
  url: null,
  revision: 0,
  missing: true,
};

const entries = new Map<string, ProjectFaviconEntry>();
const readyStateByKey = new Map<string, ProjectFaviconState>();
const refCountByKey = new Map<string, number>();
const targetByKey = new Map<
  string,
  { readonly cwd: string; readonly faviconPath: string | null }
>();
const renewalTimersByKey = new Map<string, ReturnType<typeof setTimeout>>();
const { subscribe, notify: notifyListeners } = createExternalStoreCache();
const queue: QueueJob[] = [];
const queuedKeys = new Set<string>();
const inFlightKeys = new Set<string>();
let activeCount = 0;
let hydratedFromSession = false;
let cacheEpoch = 0;
let nextRevision = 0;
const EMPTY_FAVICON_URL_MAP: ReadonlyMap<string, string> = new Map();
const multiUrlSnapshotByKeys = new Map<string, ReadonlyMap<string, string>>();

function emitChange(): void {
  multiUrlSnapshotByKeys.clear();
  notifyListeners();
}

function getReadyFaviconUrlsSnapshot(keysJson: string): ReadonlyMap<string, string> {
  if (keysJson === "[]") return EMPTY_FAVICON_URL_MAP;
  hydrateFromSessionStorage();
  const cached = multiUrlSnapshotByKeys.get(keysJson);
  if (cached !== undefined) return cached;
  const keys = JSON.parse(keysJson) as ReadonlyArray<string>;
  const urls = new Map<string, string>();
  for (const key of keys) {
    const state = getReadyFaviconStateSnapshot(key);
    if (!state.missing && state.url !== null) {
      urls.set(key, state.url);
    }
  }
  const result = urls.size > 0 ? urls : EMPTY_FAVICON_URL_MAP;
  if (multiUrlSnapshotByKeys.size >= 32) {
    multiUrlSnapshotByKeys.clear();
  }
  multiUrlSnapshotByKeys.set(keysJson, result);
  return result;
}

export function getProjectFaviconKey(cwd: string, faviconPath?: string | null): string {
  return `${cwd}\0${faviconPath ?? ""}`;
}

export function resolveProjectFaviconKey(
  project: ProjectFaviconTarget | null | undefined,
): string | null {
  if (project == null || project.workspaceRoot.length === 0 || project.projectIcon != null) {
    return null;
  }
  const normalizedPath =
    project.faviconPath && project.faviconPath.length > 0 ? project.faviconPath : null;
  return getProjectFaviconKey(project.workspaceRoot, normalizedPath);
}

function isMissingFaviconUrl(url: string): boolean {
  try {
    const pathname = new URL(url, "https://hobotnica.invalid").pathname;
    return pathname.endsWith(`/${PROJECT_FAVICON_FALLBACK_MARKER}`);
  } catch {
    return url.endsWith(`/${PROJECT_FAVICON_FALLBACK_MARKER}`);
  }
}

function isValidAssetFaviconUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ASSET_URL_LENGTH ||
    trimmed.startsWith("//") ||
    !ASSET_URL_PATTERN.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed, "https://hobotnica.invalid");
    if (
      parsed.origin !== "https://hobotnica.invalid" ||
      parsed.pathname !== trimmed ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return !isMissingFaviconUrl(trimmed);
}

function clearRenewalTimer(key: string): void {
  const timer = renewalTimersByKey.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    renewalTimersByKey.delete(key);
  }
}

function scheduleRenewalForKey(key: string, minDelayMs?: number): void {
  clearRenewalTimer(key);
  if ((refCountByKey.get(key) ?? 0) <= 0) return;
  const target = targetByKey.get(key);
  if (target === undefined) return;
  if (useCockpitStore.getState().connectionState !== "connected") return;
  const entry = entries.get(key);
  const now = Date.now();
  const isReady = entry !== undefined && entry.status === "ready" && entry.url !== null;
  const isCooldownIdle = entry !== undefined && entry.status === "idle" && entry.expiresAtMs > now;
  if (!isReady && !isCooldownIdle) return;

  const rawDelayMs = isReady
    ? entry.expiresAtMs - PROACTIVE_REFRESH_BUFFER_MS - now
    : entry.expiresAtMs - now;
  const computedDelayMs =
    minDelayMs !== undefined
      ? Math.max(minDelayMs, rawDelayMs)
      : rawDelayMs > 0
        ? rawDelayMs
        : entry.expiresAtMs > now
          ? Math.max(1_000, Math.floor((entry.expiresAtMs - now) / 2))
          : ERROR_RETRY_COOLDOWN_MS;
  const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, computedDelayMs));
  const scheduledEpoch = cacheEpoch;

  const timer = setTimeout(() => {
    renewalTimersByKey.delete(key);
    if (scheduledEpoch !== cacheEpoch) return;
    if ((refCountByKey.get(key) ?? 0) <= 0) return;
    const currentTarget = targetByKey.get(key);
    if (currentTarget === undefined) return;
    if (useCockpitStore.getState().connectionState !== "connected") return;
    const currentEntry = entries.get(key);
    if (currentEntry !== undefined && currentEntry.status === "ready") {
      const remaining = currentEntry.expiresAtMs - PROACTIVE_REFRESH_BUFFER_MS - Date.now();
      if (remaining > 0) {
        scheduleRenewalForKey(key);
        return;
      }
    }
    enqueueJob(currentTarget.cwd, currentTarget.faviconPath);
  }, delayMs);
  renewalTimersByKey.set(key, timer);
}

function getSessionStorage(): Storage | null {
  try {
    return globalThis.window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function hydrateFromSessionStorage(): void {
  if (hydratedFromSession) return;
  hydratedFromSession = true;
  const storage = getSessionStorage();
  if (storage === null) return;
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [key, value] of Object.entries(parsed as Readonly<Record<string, unknown>>)) {
      if (typeof value !== "object" || value === null) continue;
      const candidate = value as Readonly<Record<string, unknown>>;
      if (
        !isValidAssetFaviconUrl(candidate.url) ||
        typeof candidate.expiresAtMs !== "number" ||
        !Number.isFinite(candidate.expiresAtMs) ||
        now >= candidate.expiresAtMs - SESSION_MIN_TTL_MS
      ) {
        continue;
      }
      if (!entries.has(key)) {
        const cleanUrl = candidate.url.trim();
        entries.set(key, {
          status: "ready",
          url: cleanUrl,
          expiresAtMs: candidate.expiresAtMs,
        });
        readyStateByKey.set(key, {
          url: cleanUrl,
          revision: ++nextRevision,
          missing: false,
        });
      }
    }
  } catch {
    // Ignore private-browsing or malformed sessionStorage payloads.
  }
}

function persistToSessionStorage(): void {
  const storage = getSessionStorage();
  if (storage === null) return;
  const now = Date.now();
  const serializable: Array<
    readonly [string, { readonly url: string; readonly expiresAtMs: number }]
  > = [];
  for (const [key, entry] of entries) {
    if (
      entry.status === "ready" &&
      entry.url !== null &&
      isValidAssetFaviconUrl(entry.url) &&
      now < entry.expiresAtMs - SESSION_MIN_TTL_MS
    ) {
      serializable.push([key, { url: entry.url, expiresAtMs: entry.expiresAtMs }]);
    }
  }
  const bounded =
    serializable.length > MAX_SESSION_ENTRIES
      ? serializable.slice(serializable.length - MAX_SESSION_ENTRIES)
      : serializable;
  try {
    if (bounded.length === 0) {
      storage.removeItem(SESSION_STORAGE_KEY);
    } else {
      storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(Object.fromEntries(bounded)));
    }
  } catch {
    // Ignore storage quota or security errors.
  }
}

function getEntrySnapshot(key: string | null): ProjectFaviconEntry {
  if (key === null) return IDLE_ENTRY;
  hydrateFromSessionStorage();
  return entries.get(key) ?? IDLE_ENTRY;
}

function getReadyFaviconStateSnapshot(key: string | null): ProjectFaviconState {
  if (key === null) return EMPTY_FAVICON_STATE;
  hydrateFromSessionStorage();
  const entry = entries.get(key);
  if (entry === undefined) return EMPTY_FAVICON_STATE;
  if (entry.status === "missing" && Date.now() < entry.expiresAtMs) {
    return MISSING_FAVICON_STATE;
  }
  if (entry.status !== "ready" || entry.url === null || Date.now() >= entry.expiresAtMs) {
    return EMPTY_FAVICON_STATE;
  }
  return readyStateByKey.get(key) ?? EMPTY_FAVICON_STATE;
}

function pumpQueue(): void {
  while (activeCount < MAX_CONCURRENT_MINTS && queue.length > 0) {
    const storeState = useCockpitStore.getState();
    if (storeState.connectionState !== "connected") {
      return;
    }

    const job = queue.shift()!;
    queuedKeys.delete(job.key);
    if (inFlightKeys.has(job.key)) {
      continue;
    }

    inFlightKeys.add(job.key);
    activeCount += 1;

    const existing = entries.get(job.key);
    const hasWarmUrl =
      existing !== undefined &&
      existing.status === "ready" &&
      existing.url !== null &&
      Date.now() < existing.expiresAtMs;
    if (!hasWarmUrl) {
      entries.set(job.key, {
        status: "loading",
        url: null,
        expiresAtMs: 0,
      });
      readyStateByKey.delete(job.key);
      emitChange();
    }

    const jobEpoch = cacheEpoch;
    const resource =
      job.faviconPath && job.faviconPath.length > 0
        ? { _tag: "project-favicon" as const, cwd: job.cwd, path: job.faviconPath }
        : { _tag: "project-favicon" as const, cwd: job.cwd };

    void storeState
      .mintAssetUrl({ resource })
      .then((result) => {
        if (jobEpoch !== cacheEpoch) return;
        const now = Date.now();
        if (isMissingFaviconUrl(result.relativeUrl)) {
          clearRenewalTimer(job.key);
          readyStateByKey.delete(job.key);
          entries.set(job.key, {
            status: "missing",
            url: null,
            expiresAtMs: now + MISSING_CACHE_TTL_MS,
          });
          persistToSessionStorage();
        } else if (isValidAssetFaviconUrl(result.relativeUrl)) {
          const cleanUrl = result.relativeUrl.trim();
          const expiresAtMs =
            typeof result.expiresAt === "number" && Number.isFinite(result.expiresAt)
              ? result.expiresAt
              : now + DEFAULT_ASSET_TTL_MS;
          entries.set(job.key, {
            status: "ready",
            url: cleanUrl,
            expiresAtMs,
          });
          readyStateByKey.set(job.key, {
            url: cleanUrl,
            revision: ++nextRevision,
            missing: false,
          });
          scheduleRenewalForKey(job.key);
          persistToSessionStorage();
        } else {
          clearRenewalTimer(job.key);
          readyStateByKey.delete(job.key);
          entries.set(job.key, {
            status: "missing",
            url: null,
            expiresAtMs: now + MISSING_CACHE_TTL_MS,
          });
          persistToSessionStorage();
        }
        emitChange();
      })
      .catch(() => {
        if (jobEpoch !== cacheEpoch) return;
        const current = entries.get(job.key);
        if (
          current !== undefined &&
          current.status === "ready" &&
          current.url !== null &&
          Date.now() < current.expiresAtMs
        ) {
          scheduleRenewalForKey(job.key, ERROR_RETRY_COOLDOWN_MS);
          return;
        }
        readyStateByKey.delete(job.key);
        entries.set(job.key, {
          status: "idle",
          url: null,
          expiresAtMs: Date.now() + ERROR_RETRY_COOLDOWN_MS,
        });
        scheduleRenewalForKey(job.key, ERROR_RETRY_COOLDOWN_MS);
        emitChange();
      })
      .finally(() => {
        if (jobEpoch !== cacheEpoch) return;
        inFlightKeys.delete(job.key);
        activeCount = Math.max(0, activeCount - 1);
        pumpQueue();
      });
  }
}

function enqueueJob(cwd: string, faviconPath?: string | null): void {
  const normalizedPath = faviconPath && faviconPath.length > 0 ? faviconPath : null;
  const key = getProjectFaviconKey(cwd, normalizedPath);
  if (inFlightKeys.has(key) || queuedKeys.has(key)) {
    return;
  }
  queuedKeys.add(key);
  queue.push({ key, cwd, faviconPath: normalizedPath });
  pumpQueue();
}

function ensureProjectFavicon(cwd: string, faviconPath?: string | null): void {
  hydrateFromSessionStorage();
  const normalizedPath = faviconPath && faviconPath.length > 0 ? faviconPath : null;
  const key = getProjectFaviconKey(cwd, normalizedPath);
  if (inFlightKeys.has(key) || queuedKeys.has(key)) {
    pumpQueue();
    return;
  }

  const now = Date.now();
  const existing = entries.get(key);
  if (existing !== undefined) {
    if (existing.status === "missing" && now < existing.expiresAtMs) {
      return;
    }
    if (existing.status === "ready" && now < existing.expiresAtMs - PROACTIVE_REFRESH_BUFFER_MS) {
      scheduleRenewalForKey(key);
      return;
    }
    if (existing.status === "idle" && existing.expiresAtMs > now) {
      return;
    }
  }

  enqueueJob(cwd, normalizedPath);
}

export function refreshProjectFavicon(cwd: string, faviconPath?: string | null): void {
  if (!cwd) return;
  hydrateFromSessionStorage();
  const normalizedPath = faviconPath && faviconPath.length > 0 ? faviconPath : null;
  const key = getProjectFaviconKey(cwd, normalizedPath);
  clearRenewalTimer(key);
  entries.delete(key);
  readyStateByKey.delete(key);
  persistToSessionStorage();
  emitChange();
  if (useCockpitStore.getState().connectionState === "connected") {
    enqueueJob(cwd, normalizedPath);
  }
}

export function getProjectFaviconEntryForTest(
  cwd: string,
  faviconPath?: string | null,
): ProjectFaviconEntry {
  return getEntrySnapshot(getProjectFaviconKey(cwd, faviconPath));
}

export function useProjectFaviconState(
  project: ProjectFaviconTarget | null | undefined,
): ProjectFaviconState {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const shouldFetch =
    project != null && project.workspaceRoot.length > 0 && project.projectIcon == null;
  const cwd = shouldFetch ? project.workspaceRoot : null;
  const normalizedPath =
    shouldFetch && project.faviconPath && project.faviconPath.length > 0
      ? project.faviconPath
      : null;
  const key = cwd !== null ? getProjectFaviconKey(cwd, normalizedPath) : null;

  const state = useSyncExternalStore(
    subscribe,
    () => getReadyFaviconStateSnapshot(key),
    () => EMPTY_FAVICON_STATE,
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mounted subscribers, triggers favicon URL minting, and schedules proactive renewal
  useEffect(() => {
    if (cwd === null || key === null) return;
    const registrationEpoch = cacheEpoch;
    refCountByKey.set(key, (refCountByKey.get(key) ?? 0) + 1);
    targetByKey.set(key, { cwd, faviconPath: normalizedPath });
    if (connectionState === "connected") {
      ensureProjectFavicon(cwd, normalizedPath);
      scheduleRenewalForKey(key);
    }
    return () => {
      if (registrationEpoch !== cacheEpoch) return;
      const nextCount = (refCountByKey.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        refCountByKey.delete(key);
        targetByKey.delete(key);
        clearRenewalTimer(key);
      } else {
        refCountByKey.set(key, nextCount);
      }
    };
  }, [connectionState, cwd, key, normalizedPath]);

  return state;
}

export function useProjectFaviconUrls(
  projects: ReadonlyArray<ProjectFaviconTarget | null | undefined>,
): ReadonlyMap<string, string> {
  const connectionState = useCockpitStore((state) => state.connectionState);
  const uniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (const project of projects) {
    const key = resolveProjectFaviconKey(project);
    if (key !== null && !seen.has(key)) {
      seen.add(key);
      uniqueKeys.push(key);
    }
  }
  uniqueKeys.sort();
  const keysJson = JSON.stringify(uniqueKeys);
  const urls = useSyncExternalStore(
    subscribe,
    () => getReadyFaviconUrlsSnapshot(keysJson),
    () => EMPTY_FAVICON_URL_MAP,
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mounted subscribers, triggers favicon URL minting, and schedules proactive renewal
  useEffect(() => {
    const keys = JSON.parse(keysJson) as ReadonlyArray<string>;
    if (keys.length === 0) return;
    const registrationEpoch = cacheEpoch;
    for (const key of keys) {
      const sep = key.indexOf("\0");
      const cwd = sep >= 0 ? key.slice(0, sep) : key;
      const rawPath = sep >= 0 ? key.slice(sep + 1) : "";
      const faviconPath = rawPath.length > 0 ? rawPath : null;
      refCountByKey.set(key, (refCountByKey.get(key) ?? 0) + 1);
      targetByKey.set(key, { cwd, faviconPath });
      if (connectionState === "connected") {
        ensureProjectFavicon(cwd, faviconPath);
        scheduleRenewalForKey(key);
      }
    }
    return () => {
      if (registrationEpoch !== cacheEpoch) return;
      for (const key of keys) {
        const nextCount = (refCountByKey.get(key) ?? 1) - 1;
        if (nextCount <= 0) {
          refCountByKey.delete(key);
          targetByKey.delete(key);
          clearRenewalTimer(key);
        } else {
          refCountByKey.set(key, nextCount);
        }
      }
    };
  }, [connectionState, keysJson]);

  return urls;
}

export function resetProjectFaviconCacheForTest(): void {
  cacheEpoch += 1;
  for (const timer of renewalTimersByKey.values()) {
    clearTimeout(timer);
  }
  renewalTimersByKey.clear();
  refCountByKey.clear();
  targetByKey.clear();
  entries.clear();
  readyStateByKey.clear();
  queue.length = 0;
  queuedKeys.clear();
  inFlightKeys.clear();
  activeCount = 0;
  hydratedFromSession = false;
  nextRevision = 0;
  const storage = getSessionStorage();
  if (storage !== null) {
    try {
      storage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage access errors in test or private contexts.
    }
  }
  emitChange();
}

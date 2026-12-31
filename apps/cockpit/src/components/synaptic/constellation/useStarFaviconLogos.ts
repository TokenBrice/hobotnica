import { deriveProjectSlug } from "@hobotnica/shared/path";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  buildClaudeVillePortraitUrl,
  notifyClaudeVillePortraitLoadError,
  subscribeClaudeVillePortraitHealthyReprobe,
  useClaudeVillePortraitStatus,
} from "../../../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import type { ConstellationSystem } from "../../../state/constellationSelectors.ts";
import {
  refreshProjectFavicon,
  resolveProjectFaviconKey,
  useProjectFaviconUrls,
} from "../../../state/projectFaviconCache.ts";
import {
  extractPortraitEffort,
  resolvePortraitMood,
  resolvePortraitProviderDriver,
} from "../../ThreadCardParts.tsx";
import type { StarCoreLogo } from "./constellationPainter.ts";
import type { StarSystemMark } from "./constellationScene.ts";

interface PendingStarLogo {
  readonly url: string;
  readonly controller: AbortController;
}

interface ReadyStarLogo {
  readonly url: string;
  readonly logo: StarCoreLogo;
}

const EMPTY_PROJECT_LOGOS: ReadonlyMap<string, StarCoreLogo> = new Map();

/** Decodes each project's favicon once per URL; both render tiers draw only logos that finished decoding. */
export function useStarFaviconLogos(systems: ReadonlyArray<ConstellationSystem>): {
  readonly faviconUrlsByKey: ReadonlyMap<string, string>;
  readonly readyLogosByKey: ReadonlyMap<string, ReadyStarLogo>;
} {
  const [readyLogosByKey, setReadyLogosByKey] = useState<ReadonlyMap<string, ReadyStarLogo>>(
    () => new Map(),
  );

  const systemProjects = useMemo(() => systems.map((sys) => sys.project), [systems]);
  const faviconUrlsByKey = useProjectFaviconUrls(systemProjects);
  // Drops decoded images for projects that left the map or changed their logo.
  const liveLogos = [...readyLogosByKey].filter(
    ([key, ready]) => faviconUrlsByKey.get(key) === ready.url,
  );
  if (liveLogos.length !== readyLogosByKey.size) setReadyLogosByKey(new Map(liveLogos));
  const pendingLogosRef = useRef<Map<string, PendingStarLogo>>(new Map());
  const activeFaviconUrlsRef = useRef<ReadonlyMap<string, string>>(faviconUrlsByKey);
  const retriedLogoKeysRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifetime and cancels pending favicon Image decoders on unmount
  useEffect(() => {
    mountedRef.current = true;
    const pending = pendingLogosRef.current;
    return () => {
      mountedRef.current = false;
      for (const entry of pending.values()) {
        entry.controller.abort();
      }
      pending.clear();
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- decodes project favicon images asynchronously for Canvas and SVG star cores
  useEffect(() => {
    activeFaviconUrlsRef.current = faviconUrlsByKey;
    const pending = pendingLogosRef.current;
    for (const [key, entry] of pending) {
      if (faviconUrlsByKey.get(key) !== entry.url) {
        entry.controller.abort();
        pending.delete(key);
      }
    }
    if (typeof Image === "undefined") return;

    const commitReady = (key: string, url: string, img: HTMLImageElement) => {
      if (!mountedRef.current || activeFaviconUrlsRef.current.get(key) !== url) return;
      const width = img.naturalWidth > 0 ? img.naturalWidth : img.width;
      const height = img.naturalHeight > 0 ? img.naturalHeight : img.height;
      if (!(width > 0 && height > 0)) return;
      retriedLogoKeysRef.current.delete(key);
      setReadyLogosByKey((prev) => {
        const existingReady = prev.get(key);
        if (
          existingReady !== undefined &&
          existingReady.url === url &&
          existingReady.logo.source === img
        ) {
          return prev;
        }
        const next = new Map(prev);
        next.set(key, { url, logo: { source: img, width, height } });
        return next;
      });
    };

    const commitError = (key: string, url: string) => {
      if (!mountedRef.current || activeFaviconUrlsRef.current.get(key) !== url) return;
      setReadyLogosByKey((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
      if (!retriedLogoKeysRef.current.has(key)) {
        retriedLogoKeysRef.current.add(key);
        const sep = key.indexOf("\0");
        const cwd = sep >= 0 ? key.slice(0, sep) : key;
        const rawPath = sep >= 0 ? key.slice(sep + 1) : "";
        refreshProjectFavicon(cwd, rawPath.length > 0 ? rawPath : null);
      }
    };

    for (const [key, url] of faviconUrlsByKey) {
      const existing = pending.get(key);
      if (existing !== undefined && existing.url === url) continue;
      const controller = new AbortController();
      const img = new Image();
      img.decoding = "async";
      const entry: PendingStarLogo = { url, controller };
      pending.set(key, entry);
      const onLoad = () => {
        if (controller.signal.aborted || pending.get(key) !== entry) return;
        commitReady(key, url, img);
      };
      const onError = () => {
        if (controller.signal.aborted || pending.get(key) !== entry) return;
        commitError(key, url);
      };
      if (typeof img.addEventListener === "function") {
        img.addEventListener("load", onLoad, { signal: controller.signal });
        img.addEventListener("error", onError, { signal: controller.signal });
      } else {
        img.onload = onLoad;
        img.onerror = onError;
      }
      img.src = url;
      if (img.complete && (img.naturalWidth > 0 || img.width > 0)) {
        queueMicrotask(onLoad);
      }
    }
  }, [faviconUrlsByKey]);

  return { faviconUrlsByKey, readyLogosByKey };
}

/** Maps decoded logos onto the scene's projects: image sources for Canvas and URLs for SVG. */
export function resolveSceneStarLogos(
  systems: ReadonlyArray<StarSystemMark>,
  faviconUrlsByKey: ReadonlyMap<string, string>,
  readyLogosByKey: ReadonlyMap<string, ReadyStarLogo>,
): {
  readonly projectLogosById: ReadonlyMap<string, StarCoreLogo>;
  readonly projectLogoUrlsById: ReadonlyMap<string, string>;
} {
  const logos = new Map<string, StarCoreLogo>();
  const urls = new Map<string, string>();
  for (const sys of systems) {
    if (logos.has(sys.projectId)) continue;
    const key = resolveProjectFaviconKey(sys.system.project);
    if (key === null) continue;
    const url = faviconUrlsByKey.get(key);
    const ready = readyLogosByKey.get(key);
    if (url !== undefined && ready !== undefined && ready.url === url) {
      logos.set(sys.projectId, ready.logo);
      urls.set(sys.projectId, url);
    }
  }
  return {
    projectLogosById: logos.size > 0 ? logos : EMPTY_PROJECT_LOGOS,
    projectLogoUrlsById: urls,
  };
}

interface StarPortraitTarget {
  readonly identityKey: string;
  readonly url: string;
  readonly requestKey: string;
}

interface ReadyStarPortrait {
  readonly identityKey: string;
  readonly url: string;
  readonly logo: StarCoreLogo;
}

interface PendingStarPortrait {
  readonly requestKey: string;
  readonly controller: AbortController;
}

interface SettledStarPortrait {
  readonly requestKey: string;
  readonly status: "ready" | "failed";
  readonly failedAttempts: number;
  readonly retryAfterNonce: number;
}

const MAX_PORTRAIT_RETRY_ATTEMPTS = 1;
const EMPTY_THREAD_PORTRAITS: ReadonlyMap<string, StarCoreLogo> = new Map();
const EMPTY_THREAD_PORTRAIT_URLS: ReadonlyMap<string, string> = new Map();

/**
 * Decodes ClaudeVille portraits for Tier 1 (Global CoS) and Tier 2 (Project CoS) star cores.
 * Strictly gated on showClaudeVillePortraits, presence of a CoS star, and portraitStatus availability;
 * empty or Tier 3-only maps never probe status or fetch portraits.
 */
export function useStarChiefPortraits(
  systems: ReadonlyArray<ConstellationSystem>,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): {
  readonly portraitTargetsByThreadId: ReadonlyMap<string, StarPortraitTarget>;
  readonly readyPortraitsByThreadId: ReadonlyMap<string, ReadyStarPortrait>;
  readonly reportPortraitRenderError: (threadId: string, url: string) => void;
} {
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const hasChiefStars = useMemo(
    () => showClaudeVillePortraits && systems.some((sys) => sys.chiefOfStaffScope !== null),
    [showClaudeVillePortraits, systems],
  );
  const portraitStatus = useClaudeVillePortraitStatus(hasChiefStars);
  const portraitsActive = hasChiefStars && portraitStatus.available && portraitStatus.checked;

  const portraitTargetsByThreadId = useMemo(() => {
    if (!portraitsActive) return new Map<string, StarPortraitTarget>();
    const map = new Map<string, StarPortraitTarget>();
    for (const sys of systems) {
      if (sys.chiefOfStaffScope === null) continue;
      const { thread, status } = sys.thread;
      const providerKey = thread.modelSelection.instanceId || thread.providerInstanceId;
      const provider = resolvePortraitProviderDriver(providerKey, providerDriverByInstanceId);
      const model = thread.modelSelection.model;
      const effort = extractPortraitEffort(thread.modelSelection.options);
      const project = deriveProjectSlug(sys.project ?? { title: sys.projectTitle });
      const mood = resolvePortraitMood(status);
      const url = buildClaudeVillePortraitUrl({
        provider,
        model,
        effort,
        chiefOfStaffScope: sys.chiefOfStaffScope,
        project,
        threadId: thread.id,
        mood,
        size: 64,
        assetVersion: portraitStatus.assetVersion,
        revision: thread.activeProviderThreadId,
      });
      // Role/project/model identity invalidates immediately; mood/assetVersion/binding swaps keep the current bust visible until decoded.
      const identityKey = `${provider ?? ""}\u0000${model ?? ""}\u0000${effort ?? ""}\u0000${sys.chiefOfStaffScope}\u0000${project ?? ""}`;
      map.set(thread.id, {
        identityKey,
        url,
        requestKey: `${url}#${portraitStatus.statusEpoch}`,
      });
    }
    return map;
  }, [
    portraitsActive,
    portraitStatus.assetVersion,
    portraitStatus.statusEpoch,
    providerDriverByInstanceId,
    systems,
  ]);

  const [readyPortraitsByThreadId, setReadyPortraitsByThreadId] = useState<
    ReadonlyMap<string, ReadyStarPortrait>
  >(() => new Map());
  const [retryNonce, setRetryNonce] = useState(0);

  // Immediately drop decoded portraits when ClaudeVille turns off or a star's CoS role/project changes.
  const livePortraits = [...readyPortraitsByThreadId].filter(([threadId, ready]) => {
    const target = portraitTargetsByThreadId.get(threadId);
    return target !== undefined && target.identityKey === ready.identityKey;
  });
  if (livePortraits.length !== readyPortraitsByThreadId.size) {
    setReadyPortraitsByThreadId(new Map(livePortraits));
  }

  const pendingRef = useRef<Map<string, PendingStarPortrait>>(new Map());
  const settledRef = useRef<Map<string, SettledStarPortrait>>(new Map());
  const activeTargetsRef =
    useRef<ReadonlyMap<string, StarPortraitTarget>>(portraitTargetsByThreadId);
  const retryNonceRef = useRef(0);
  const mountedRef = useRef(true);

  const reportPortraitRenderError = useCallback((threadId: string, url: string) => {
    const activeTarget = activeTargetsRef.current.get(threadId);
    if (activeTarget !== undefined && activeTarget.url === url) {
      const prevSettled = settledRef.current.get(threadId);
      const nextAttempts =
        prevSettled !== undefined && prevSettled.requestKey === activeTarget.requestKey
          ? prevSettled.failedAttempts + 1
          : 1;
      settledRef.current.set(threadId, {
        requestKey: activeTarget.requestKey,
        status: "failed",
        failedAttempts: nextAttempts,
        retryAfterNonce: retryNonceRef.current,
      });
    }
    setReadyPortraitsByThreadId((prev) => {
      const existingReady = prev.get(threadId);
      if (existingReady === undefined || existingReady.url !== url) return prev;
      const next = new Map(prev);
      next.delete(threadId);
      return next;
    });
    notifyClaudeVillePortraitLoadError();
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifetime, cancels pending decoders on unmount, and listens for healthy re-probes to run bounded retries
  useEffect(() => {
    mountedRef.current = true;
    const pending = pendingRef.current;
    const settled = settledRef.current;
    const unsubscribeReprobe = subscribeClaudeVillePortraitHealthyReprobe(() => {
      if (!mountedRef.current) return;
      let hasRetryableFailure = false;
      for (const [threadId, entry] of settled) {
        const target = activeTargetsRef.current.get(threadId);
        if (
          target !== undefined &&
          target.requestKey === entry.requestKey &&
          entry.status === "failed" &&
          entry.failedAttempts <= MAX_PORTRAIT_RETRY_ATTEMPTS
        ) {
          hasRetryableFailure = true;
          break;
        }
      }
      if (hasRetryableFailure) {
        setRetryNonce((value) => value + 1);
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribeReprobe();
      for (const entry of pending.values()) {
        entry.controller.abort();
      }
      pending.clear();
      settled.clear();
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- decodes Chief of Staff portrait images asynchronously for Canvas and SVG star cores
  useEffect(() => {
    activeTargetsRef.current = portraitTargetsByThreadId;
    retryNonceRef.current = retryNonce;
    const pending = pendingRef.current;
    const settled = settledRef.current;
    for (const [threadId, entry] of pending) {
      if (portraitTargetsByThreadId.get(threadId)?.requestKey !== entry.requestKey) {
        entry.controller.abort();
        pending.delete(threadId);
      }
    }
    for (const [threadId, entry] of settled) {
      if (portraitTargetsByThreadId.get(threadId)?.requestKey !== entry.requestKey) {
        settled.delete(threadId);
      }
    }
    if (typeof Image === "undefined") return;

    const commitError = (threadId: string, target: StarPortraitTarget) => {
      if (
        !mountedRef.current ||
        activeTargetsRef.current.get(threadId)?.requestKey !== target.requestKey
      ) {
        return;
      }
      const prevSettled = settled.get(threadId);
      const failedAttempts =
        prevSettled !== undefined && prevSettled.requestKey === target.requestKey
          ? prevSettled.failedAttempts + 1
          : 1;
      settled.set(threadId, {
        requestKey: target.requestKey,
        status: "failed",
        failedAttempts,
        retryAfterNonce: retryNonceRef.current,
      });
      setReadyPortraitsByThreadId((prev) => {
        const existingReady = prev.get(threadId);
        if (existingReady === undefined) return prev;
        if (existingReady.url !== target.url && failedAttempts <= MAX_PORTRAIT_RETRY_ATTEMPTS) {
          return prev;
        }
        const next = new Map(prev);
        next.delete(threadId);
        return next;
      });
      notifyClaudeVillePortraitLoadError();
    };

    const commitReady = (threadId: string, target: StarPortraitTarget, img: HTMLImageElement) => {
      if (
        !mountedRef.current ||
        activeTargetsRef.current.get(threadId)?.requestKey !== target.requestKey
      ) {
        return;
      }
      const width = img.naturalWidth > 0 ? img.naturalWidth : img.width;
      const height = img.naturalHeight > 0 ? img.naturalHeight : img.height;
      if (!(width > 0 && height > 0)) {
        commitError(threadId, target);
        return;
      }
      settled.set(threadId, {
        requestKey: target.requestKey,
        status: "ready",
        failedAttempts: 0,
        retryAfterNonce: retryNonceRef.current,
      });
      setReadyPortraitsByThreadId((prev) => {
        const existingReady = prev.get(threadId);
        if (
          existingReady !== undefined &&
          existingReady.url === target.url &&
          existingReady.identityKey === target.identityKey &&
          existingReady.logo.source === img
        ) {
          return prev;
        }
        const next = new Map(prev);
        next.set(threadId, {
          identityKey: target.identityKey,
          url: target.url,
          logo: { source: img, width, height },
        });
        return next;
      });
    };

    for (const [threadId, target] of portraitTargetsByThreadId) {
      const existingPending = pending.get(threadId);
      if (existingPending !== undefined && existingPending.requestKey === target.requestKey) {
        continue;
      }
      const existingSettled = settled.get(threadId);
      if (existingSettled !== undefined && existingSettled.requestKey === target.requestKey) {
        if (existingSettled.status === "ready") continue;
        if (existingSettled.failedAttempts > MAX_PORTRAIT_RETRY_ATTEMPTS) continue;
        // Only retry a failed decode after a subsequent healthy re-probe bumped retryNonce.
        if (retryNonce <= existingSettled.retryAfterNonce) continue;
      }
      const controller = new AbortController();
      const img = new Image();
      img.decoding = "async";
      const entry: PendingStarPortrait = { requestKey: target.requestKey, controller };
      pending.set(threadId, entry);
      const onLoad = () => {
        if (controller.signal.aborted || pending.get(threadId) !== entry) return;
        pending.delete(threadId);
        commitReady(threadId, target, img);
      };
      const onError = () => {
        if (controller.signal.aborted || pending.get(threadId) !== entry) return;
        pending.delete(threadId);
        commitError(threadId, target);
      };
      if (typeof img.addEventListener === "function") {
        img.addEventListener("load", onLoad, { signal: controller.signal });
        img.addEventListener("error", onError, { signal: controller.signal });
      } else {
        img.onload = onLoad;
        img.onerror = onError;
      }
      img.src = target.url;
      if (img.complete && (img.naturalWidth > 0 || img.width > 0)) {
        queueMicrotask(onLoad);
      }
    }
  }, [portraitTargetsByThreadId, retryNonce]);

  return { portraitTargetsByThreadId, readyPortraitsByThreadId, reportPortraitRenderError };
}

/** Maps decoded CoS portraits onto Tier 1/2 scene stars: image sources for Canvas and URLs for SVG. */
export function resolveSceneStarPortraits(
  systems: ReadonlyArray<StarSystemMark>,
  portraitTargetsByThreadId: ReadonlyMap<string, StarPortraitTarget>,
  readyPortraitsByThreadId: ReadonlyMap<string, ReadyStarPortrait>,
): {
  readonly threadPortraitsById: ReadonlyMap<string, StarCoreLogo>;
  readonly threadPortraitUrlsById: ReadonlyMap<string, string>;
} {
  const portraits = new Map<string, StarCoreLogo>();
  const urls = new Map<string, string>();
  for (const sys of systems) {
    if (sys.chiefOfStaffScope === null) continue;
    const target = portraitTargetsByThreadId.get(sys.threadId);
    const ready = readyPortraitsByThreadId.get(sys.threadId);
    if (target !== undefined && ready !== undefined && ready.identityKey === target.identityKey) {
      portraits.set(sys.threadId, ready.logo);
      urls.set(sys.threadId, ready.url);
    }
  }
  return {
    threadPortraitsById: portraits.size > 0 ? portraits : EMPTY_THREAD_PORTRAITS,
    threadPortraitUrlsById: urls.size > 0 ? urls : EMPTY_THREAD_PORTRAIT_URLS,
  };
}

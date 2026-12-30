import { useEffect, useMemo, useRef, useState } from "react";

import type { ConstellationSystem } from "../../../state/constellationSelectors.ts";
import {
  refreshProjectFavicon,
  resolveProjectFaviconKey,
  useProjectFaviconUrls,
} from "../../../state/projectFaviconCache.ts";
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

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import "../../../styles/synaptic-constellation-field.css";
import { useT } from "../../../i18n/index.ts";
import { formatCompactTokens } from "../../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import {
  refreshProjectFavicon,
  resolveProjectFaviconKey,
  useProjectFaviconUrls,
} from "../../../state/projectFaviconCache.ts";
import { useElementSizeWithRef } from "../../../state/useElementSize.ts";
import type {
  ConstellationAgentNode,
  ConstellationSystem,
} from "../../../state/constellationSelectors.ts";
import {
  buildProviderDriverByInstanceId,
  OrchestratorThreadCard,
  useNowMinute,
} from "../../ThreadCardParts.tsx";
import {
  DEFAULT_STAR_TOKENS,
  STAR_LOGO_BOX_RATIO,
  STAR_LOGO_CLIP_INSET,
  STAR_PLATE_WIDTH,
  computeStarPlatePlacement,
  createStarPalette,
  paintConstellationLive,
  paintStarfieldBackdrop,
  parseCssColor,
  resolveBackingScale,
  screenToWorld,
  worldToScreen,
  type StarCamera,
  type StarCoreLogo,
  type StarPaintLabels,
  type StarPalette,
  type StarPaletteTokens,
  type StarRgb,
} from "./constellationPainter.ts";
import {
  advanceOrbitalOffsets,
  buildConstellationScene,
  computeFitCamera,
  evaluateOrbitalFrame,
  hitTestConstellation,
  hoveredEnvelopeThreadId,
  resolveMarkAnchor,
  resolveSelectedMarkId,
  seatStateLabel,
  selectionThreadId,
  threadStatusLabel,
  type ConstellationFocusItem,
  type ConstellationHit,
  type ConstellationSelection,
  type OrbitalFrame,
  type StarPoint,
} from "./constellationScene.ts";

const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

const MIN_ZOOM = 0.42;
const MAX_ZOOM = 2.2;
const DRAG_THRESHOLD_PX = 5;

function subscribeMedia(query: string) {
  return (onChange: () => void) => {
    const list = globalThis.matchMedia?.(query);
    if (list === undefined) return () => {};
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  };
}

function useMediaQuery(query: string): boolean {
  const subscribe = useMemo(() => subscribeMedia(query), [query]);
  return useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

function subscribeVisibility(onChange: () => void) {
  globalThis.document?.addEventListener("visibilitychange", onChange);
  return () => globalThis.document?.removeEventListener("visibilitychange", onChange);
}

let stylesheetEpoch = 0;

function isStylesheet(node: unknown): boolean {
  return (
    node instanceof HTMLStyleElement ||
    (node instanceof HTMLLinkElement && /(^|\s)stylesheet(\s|$)/iu.test(node.rel))
  );
}

function subscribeRootTheme(onChange: () => void) {
  const doc = globalThis.document;
  if (doc === undefined || typeof MutationObserver === "undefined") return () => {};
  const restyle = () => {
    stylesheetEpoch += 1;
    onChange();
  };
  const rootObserver = new MutationObserver(onChange);
  rootObserver.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-hud", "style"],
  });
  const headObserver = new MutationObserver((records) => {
    if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some(isStylesheet)))
      restyle();
  });
  if (doc.head !== null) headObserver.observe(doc.head, { childList: true });
  const onLoad = (event: Event) => {
    if (isStylesheet(event.target)) restyle();
  };
  doc.addEventListener("load", onLoad, true);
  return () => {
    rootObserver.disconnect();
    headObserver.disconnect();
    doc.removeEventListener("load", onLoad, true);
  };
}

function rootThemeKey(): string {
  const root = globalThis.document?.documentElement;
  if (root === undefined) return "";
  return `${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("data-hud") ?? ""}|${root.getAttribute("style") ?? ""}|${stylesheetEpoch}`;
}

function canvasAvailable(): boolean {
  return typeof CanvasRenderingContext2D !== "undefined";
}

function resolveCssRgb(el: HTMLElement, name: string, fallback: StarRgb): StarRgb {
  const raw = getComputedStyle(el).getPropertyValue(name).trim();
  if (raw.length === 0) return fallback;
  const parsed = parseCssColor(raw);
  if (parsed !== null) return parsed;
  const probe = document.createElement("span");
  probe.style.color = raw;
  el.appendChild(probe);
  const resolved = parseCssColor(getComputedStyle(probe).color);
  probe.remove();
  return resolved ?? fallback;
}

function readStarTokens(el: HTMLElement): StarPaletteTokens {
  return {
    canvas: resolveCssRgb(el, "--surface-canvas", DEFAULT_STAR_TOKENS.canvas),
    panel: resolveCssRgb(el, "--surface-panel", DEFAULT_STAR_TOKENS.panel),
    inkPrimary: resolveCssRgb(el, "--ink-primary", DEFAULT_STAR_TOKENS.inkPrimary),
    inkMuted: resolveCssRgb(el, "--ink-muted", DEFAULT_STAR_TOKENS.inkMuted),
    cyan: resolveCssRgb(el, "--syn-cyan", DEFAULT_STAR_TOKENS.cyan),
    brand: resolveCssRgb(el, "--accent-brand", DEFAULT_STAR_TOKENS.brand),
    amber: resolveCssRgb(el, "--status-needs-you", DEFAULT_STAR_TOKENS.amber),
    rose: resolveCssRgb(el, "--status-failed", DEFAULT_STAR_TOKENS.rose),
    mint: resolveCssRgb(el, "--status-success", DEFAULT_STAR_TOKENS.mint),
    providers: {
      codex: resolveCssRgb(el, "--provider-codex", DEFAULT_STAR_TOKENS.providers.codex),
      claude: resolveCssRgb(el, "--provider-claude", DEFAULT_STAR_TOKENS.providers.claude),
      gemini: resolveCssRgb(el, "--provider-gemini", DEFAULT_STAR_TOKENS.providers.gemini),
      glm: resolveCssRgb(el, "--provider-glm", DEFAULT_STAR_TOKENS.providers.glm),
      grok: resolveCssRgb(el, "--provider-grok", DEFAULT_STAR_TOKENS.providers.grok),
      deepseek: resolveCssRgb(el, "--provider-deepseek", DEFAULT_STAR_TOKENS.providers.deepseek),
      custom: resolveCssRgb(el, "--ink-secondary", DEFAULT_STAR_TOKENS.providers.custom),
    },
  };
}

function fitCanvas(canvas: HTMLCanvasElement, width: number, height: number): boolean {
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

function nextFocusId(
  order: ReadonlyArray<ConstellationFocusItem>,
  currentId: string,
  key: string,
): string | null {
  const current = order.find((item) => item.id === currentId) ?? order[0];
  if (current === undefined) return null;
  if (key === "Home") return order[0]?.id ?? null;
  if (key === "End") return order.at(-1)?.id ?? null;

  const threadItems = order.filter((item) => item.kind === "thread");
  const systemChildren = order.filter(
    (item) => item.threadId === current.threadId && item.kind !== "thread",
  );

  if (key === "ArrowDown") {
    if (current.kind === "thread") return systemChildren[0]?.id ?? null;
    const idx = systemChildren.findIndex((item) => item.id === current.id);
    return systemChildren[(idx + 1) % systemChildren.length]?.id ?? null;
  }
  if (key === "ArrowUp") {
    if (current.kind !== "thread") return `thread:${current.threadId}`;
    return null;
  }
  if (key === "ArrowRight" || key === "ArrowLeft") {
    const delta = key === "ArrowRight" ? 1 : -1;
    const ring = current.kind === "thread" ? threadItems : systemChildren;
    if (ring.length === 0) return null;
    const idx = ring.findIndex((item) => item.id === current.id);
    return ring[(idx + delta + ring.length) % ring.length]?.id ?? null;
  }
  return null;
}

function starPolygonPoints(cx: number, cy: number, outerR: number, innerR: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const angle = (i * Math.PI) / 4 - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    pts.push(`${(cx + Math.cos(angle) * r).toFixed(1)},${(cy + Math.sin(angle) * r).toFixed(1)}`);
  }
  return pts.join(" ");
}

function diamondPolygonPoints(cx: number, cy: number, radius: number): string {
  return `${cx},${cy - radius} ${cx + radius},${cy} ${cx},${cy + radius} ${cx - radius},${cy}`;
}

function svgBracketPath(center: StarPoint, half: number): string {
  const arm = Math.max(6, half * 0.36);
  const { x, y } = center;
  return [
    `M ${x - half} ${y - half + arm} V ${y - half} H ${x - half + arm}`,
    `M ${x + half - arm} ${y - half} H ${x + half} V ${y - half + arm}`,
    `M ${x + half} ${y + half - arm} V ${y + half} H ${x + half - arm}`,
    `M ${x - half + arm} ${y + half} H ${x - half} V ${y + half - arm}`,
  ].join(" ");
}

interface HoverTooltipData {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly kicker: string;
  readonly title: string;
  readonly meta: string;
  readonly tone: "active" | "attention" | "failed" | "quiet";
}

interface DragState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startPanX: number;
  readonly startPanY: number;
  moved: boolean;
}

interface PendingStarLogo {
  readonly url: string;
  readonly controller: AbortController;
}

interface ReadyStarLogo {
  readonly url: string;
  readonly logo: StarCoreLogo;
}

const EMPTY_PROJECT_LOGOS: ReadonlyMap<string, StarCoreLogo> = new Map();

export interface ConstellationFieldProps {
  readonly systems: ReadonlyArray<ConstellationSystem>;
  readonly selection: ConstellationSelection | null;
  readonly onSelect: (selection: ConstellationSelection | null) => void;
  /** Dismisses any open floating inspector (selection or unowned) on empty-sky click. */
  readonly onDismiss: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onInspectSeat: (node: ConstellationAgentNode) => void;
  readonly paneSlots: Readonly<Record<string, 1 | 2 | 3>>;
  readonly inspectorPort: StarPoint | null;
  readonly unownedCount?: number;
  readonly onSelectUnowned?: () => void;
}

export function ConstellationField({
  systems,
  selection,
  onSelect,
  onDismiss,
  onOpenThread,
  onInspectSeat,
  paneSlots,
  inspectorPort,
  unownedCount = 0,
  onSelectUnowned,
}: ConstellationFieldProps) {
  const t = useT("constellation");
  const svgClipPrefix = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef<HTMLCanvasElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const [stage, measuredStageRef] = useElementSizeWithRef(stageRef);

  const intensity = useCockpitStore((state) => state.hudIntensity);
  const providers = useCockpitStore((state) => state.providers);
  const nowMs = useNowMinute();
  const providerDriverByInstanceId = useMemo(
    () => buildProviderDriverByInstanceId(providers),
    [providers],
  );
  const forcedColors = useMediaQuery("(forced-colors: active)");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const visible = useSyncExternalStore(
    subscribeVisibility,
    () => globalThis.document?.visibilityState !== "hidden",
    () => true,
  );
  const themeKey = useSyncExternalStore(subscribeRootTheme, rootThemeKey, () => "");

  const [contextLost, setContextLost] = useState(false);
  const [manualCamera, setManualCamera] = useState<StarCamera | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [focusedMarkId, setFocusedMarkId] = useState<string | null>(null);
  const [tooltip, setTooltip] = useState<HoverTooltipData | null>(null);
  const [readyLogosByKey, setReadyLogosByKey] = useState<ReadonlyMap<string, ReadyStarLogo>>(
    () => new Map(),
  );

  const systemProjects = useMemo(() => systems.map((sys) => sys.project), [systems]);
  const faviconUrlsByKey = useProjectFaviconUrls(systemProjects);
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
        const next = new Map<string, ReadyStarLogo>();
        for (const [existingKey, existingValue] of prev) {
          if (activeFaviconUrlsRef.current.get(existingKey) === existingValue.url) {
            next.set(existingKey, existingValue);
          }
        }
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

  const measured = stage.width > 0 && stage.height > 0;
  const stageWidth = measured ? stage.width : 1200;
  const stageHeight = measured ? stage.height : 720;
  const material = canvasAvailable() && !forcedColors && intensity !== "stealth" && !contextLost;
  const rich = intensity === "overdrive";
  const allowMotion = material && measured && visible && !reducedMotion;

  const scene = useMemo(
    () =>
      buildConstellationScene(systems, {
        width: stageWidth,
        height: stageHeight,
        selection,
        t,
      }),
    [selection, stageHeight, stageWidth, systems, t],
  );
  const fitCamera = useMemo(
    () => computeFitCamera(scene, stageWidth, stageHeight),
    [scene, stageHeight, stageWidth],
  );
  const camera = manualCamera ?? fitCamera;
  const selectedId = resolveSelectedMarkId(scene, selection);
  const selectedThread = selectionThreadId(selection);

  const paintLabels = useMemo<StarPaintLabels>(
    () => ({
      sharedEdit: t("shared edit"),
      needsYou: t("NEEDS YOU"),
      paused: t("PAUSED"),
      failed: t("FAILED"),
    }),
    [t],
  );

  // Mutable animation refs keep orbital motion at 60fps with zero React re-renders per frame.
  const angleOffsetsRef = useRef<Map<string, number>>(new Map());
  const brakeByThreadRef = useRef<Map<string, number>>(new Map());
  const hoveredEnvelopeRef = useRef<string | null>(null);
  const focusedThreadRef = useRef<string | null>(null);
  const liveFrameRef = useRef<OrbitalFrame>(evaluateOrbitalFrame(scene, EMPTY_OFFSETS));
  const paletteCacheRef = useRef<{ readonly key: string; readonly palette: StarPalette } | null>(
    null,
  );
  const backdropKeyRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTickMsRef = useRef<number | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const lastClickRef = useRef<{ readonly id: string; readonly atMs: number } | null>(null);

  const { projectLogosById, projectLogoUrlsById } = useMemo(() => {
    const logos = new Map<string, StarCoreLogo>();
    const urls = new Map<string, string>();
    for (const sys of scene.systems) {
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
  }, [faviconUrlsByKey, readyLogosByKey, scene.systems]);

  const latestPropsRef = useRef({
    scene,
    camera,
    rich,
    selectedId,
    selectedThread,
    focusedMarkId,
    hoveredId,
    hoveredThreadId,
    inspectorPort,
    paintLabels,
    projectLogosById,
    stageWidth,
    stageHeight,
    themeKey,
    allowMotion,
    selectionKind: selection?.kind ?? null,
  });

  const staticFrame = useMemo(() => evaluateOrbitalFrame(scene, EMPTY_OFFSETS), [scene]);

  const resolvePalette = useCallback((): StarPalette => {
    const stageEl = stageRef.current;
    const key = latestPropsRef.current.themeKey;
    if (paletteCacheRef.current !== null && paletteCacheRef.current.key === key) {
      return paletteCacheRef.current.palette;
    }
    const palette = createStarPalette(
      stageEl !== null ? readStarTokens(stageEl) : DEFAULT_STAR_TOKENS,
    );
    paletteCacheRef.current = { key, palette };
    return palette;
  }, []);

  const paintBackdropNow = useCallback(() => {
    const canvas = backdropRef.current;
    if (canvas === null) return false;
    const ctx = canvas.getContext("2d");
    if (ctx === null) return false;
    const {
      stageWidth: w,
      stageHeight: h,
      camera: cam,
      rich: isRich,
      themeKey: tKey,
    } = latestPropsRef.current;
    const dpr = resolveBackingScale(w, h, globalThis.devicePixelRatio ?? 1);
    const backingW = Math.round(w * dpr);
    const backingH = Math.round(h * dpr);
    const key = `${backingW}x${backingH}|${cam.panX.toFixed(1)},${cam.panY.toFixed(1)},${cam.zoom.toFixed(3)}|${isRich}|${tKey}`;
    const resized = fitCanvas(canvas, backingW, backingH);
    if (!resized && backdropKeyRef.current === key) return true;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintStarfieldBackdrop(ctx, w, h, cam, { palette: resolvePalette(), rich: isRich });
    backdropKeyRef.current = key;
    return true;
  }, [resolvePalette]);

  const paintLiveNow = useCallback(
    (frame: OrbitalFrame) => {
      const canvas = liveRef.current;
      if (canvas === null) return false;
      const ctx = canvas.getContext("2d");
      if (ctx === null) return false;
      const props = latestPropsRef.current;
      const dpr = resolveBackingScale(
        props.stageWidth,
        props.stageHeight,
        globalThis.devicePixelRatio ?? 1,
      );
      const backingW = Math.round(props.stageWidth * dpr);
      const backingH = Math.round(props.stageHeight * dpr);
      fitCanvas(canvas, backingW, backingH);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintConstellationLive(ctx, props.stageWidth, props.stageHeight, props.scene, frame, {
        palette: resolvePalette(),
        rich: props.rich,
        camera: props.camera,
        selectedId: props.selectedId,
        selectedThreadId: props.selectedThread,
        focusedId: props.focusedMarkId,
        hoveredId: props.hoveredId,
        hoveredThreadId: props.hoveredThreadId,
        inspectorPort: props.inspectorPort,
        labels: props.paintLabels,
        projectLogos: props.projectLogosById,
      });
      return true;
    },
    [resolvePalette],
  );

  /** Determines whether any moving system is unbraked or still easing its brake factor. */
  const hasActiveKinematics = useCallback((): boolean => {
    const current = latestPropsRef.current;
    if (!current.allowMotion || !current.scene.hasMovingSatellites) return false;
    const brakes = brakeByThreadRef.current;
    const selectedBrakeThread =
      current.selectionKind === "seat" || current.selectionKind === "path"
        ? current.selectedThread
        : null;
    for (const sys of current.scene.systems) {
      if (sys.activeOrbitCount === 0) continue;
      const shouldBrake =
        sys.threadId === hoveredEnvelopeRef.current ||
        sys.threadId === focusedThreadRef.current ||
        sys.threadId === selectedBrakeThread;
      const target = shouldBrake ? 1 : 0;
      const val = brakes.get(sys.threadId) ?? 0;
      if (val < 0.999 || target === 0) return true;
    }
    return false;
  }, []);

  const startMotionLoopIfNeeded = useCallback(() => {
    if (rafRef.current !== null || !hasActiveKinematics()) return;
    const tick = (nowMs: number) => {
      rafRef.current = null;
      const current = latestPropsRef.current;
      if (!current.allowMotion || !current.scene.hasMovingSatellites) {
        lastTickMsRef.current = null;
        return;
      }
      const prevMs = lastTickMsRef.current ?? nowMs;
      lastTickMsRef.current = nowMs;
      const dt = Math.max(0, Math.min(0.05, (nowMs - prevMs) / 1000));

      const brakes = brakeByThreadRef.current;
      const selectedBrakeThread =
        current.selectionKind === "seat" || current.selectionKind === "path"
          ? current.selectedThread
          : null;
      let anyEasing = false;
      let anyMoving = false;
      for (const sys of current.scene.systems) {
        if (sys.activeOrbitCount === 0) continue;
        const shouldBrake =
          sys.threadId === hoveredEnvelopeRef.current ||
          sys.threadId === focusedThreadRef.current ||
          sys.threadId === selectedBrakeThread;
        const target = shouldBrake ? 1 : 0;
        const val = brakes.get(sys.threadId) ?? 0;
        let nextVal = val;
        if (val !== target) {
          const rate = target > val ? 5.5 : 4.5;
          nextVal = target > val ? Math.min(1, val + dt * rate) : Math.max(0, val - dt * rate);
          if (nextVal <= 0.001) {
            brakes.delete(sys.threadId);
            nextVal = 0;
          } else {
            brakes.set(sys.threadId, nextVal);
          }
          if (nextVal !== target) anyEasing = true;
        }
        if (nextVal < 0.999) anyMoving = true;
      }

      angleOffsetsRef.current = advanceOrbitalOffsets(
        current.scene,
        angleOffsetsRef.current,
        brakes,
        dt,
      );
      const nextFrame = evaluateOrbitalFrame(current.scene, angleOffsetsRef.current);
      liveFrameRef.current = nextFrame;
      if (!paintLiveNow(nextFrame)) {
        setContextLost(true);
        return;
      }
      if (anyMoving || anyEasing) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        // Every moving system has settled at brake=1: stop RAF for 0% idle CPU.
        lastTickMsRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [hasActiveKinematics, paintLiveNow]);

  // Drop cached surfaces on Activity hide/unmount so WebKitGTK reveal always repaints synchronously.
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- cancels pending animation frame and clears canvas caches on hide or unmount
  useLayoutEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastTickMsRef.current = null;
      backdropKeyRef.current = null;
      paletteCacheRef.current = null;
    },
    [],
  );

  // Synchronous initial/invalidation paint + motion-gated RAF loop (0% CPU when idle/braked/hidden/stealth).
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs dual-canvas backing stores and drives orbital RAF strictly while satellites move
  useLayoutEffect(() => {
    latestPropsRef.current = {
      scene,
      camera,
      rich,
      selectedId,
      selectedThread,
      focusedMarkId,
      hoveredId,
      hoveredThreadId,
      inspectorPort,
      paintLabels,
      projectLogosById,
      stageWidth,
      stageHeight,
      themeKey,
      allowMotion,
      selectionKind: selection?.kind ?? null,
    };

    const frameNow = evaluateOrbitalFrame(scene, angleOffsetsRef.current);
    liveFrameRef.current = frameNow;

    if (!material || !measured || !visible) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastTickMsRef.current = null;
      if (!material || !visible) {
        backdropKeyRef.current = null;
      }
      return;
    }
    const next = measuredStageRef.current;
    if (next.width !== stage.width || next.height !== stage.height) return;

    if (!paintBackdropNow() || !paintLiveNow(frameNow)) {
      setContextLost(true);
      return;
    }

    if (!hasActiveKinematics()) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastTickMsRef.current = null;
      return;
    }

    startMotionLoopIfNeeded();
  }, [
    allowMotion,
    camera,
    focusedMarkId,
    hasActiveKinematics,
    hoveredId,
    hoveredThreadId,
    inspectorPort,
    material,
    measured,
    measuredStageRef,
    paintBackdropNow,
    paintLabels,
    paintLiveNow,
    projectLogosById,
    rich,
    scene,
    selectedId,
    selectedThread,
    selection?.kind,
    stage,
    stageHeight,
    stageWidth,
    startMotionLoopIfNeeded,
    themeKey,
    visible,
  ]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops to the SVG tier when WebKit discards the canvas context
  useEffect(() => {
    if (!material) return;
    const surfaces = [backdropRef.current, liveRef.current].filter(
      (canvas): canvas is HTMLCanvasElement => canvas !== null,
    );
    const onLost = () => setContextLost(true);
    for (const canvas of surfaces) canvas.addEventListener("contextlost", onLost);
    return () => {
      for (const canvas of surfaces) canvas.removeEventListener("contextlost", onLost);
    };
  }, [material]);

  const toStagePoint = (clientX: number, clientY: number): StarPoint | null => {
    const el = stageRef.current;
    if (el === null) return null;
    const rect = el.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const buildTooltip = (hit: ConstellationHit, screenPt: StarPoint): HoverTooltipData => {
    if (hit.kind === "thread") {
      const sys = hit.mark;
      const countLabel =
        sys.system.agents.length === 1
          ? t("{count} subagent", { count: 1 })
          : t("{count} subagents", { count: sys.system.agents.length });
      return {
        id: sys.id,
        x: screenPt.x,
        y: screenPt.y,
        kicker: sys.projectTitle,
        title: sys.title,
        meta: `${threadStatusLabel(sys.system.thread, t)} · ${countLabel}`,
        tone: sys.severity,
      };
    }
    if (hit.kind === "seat") {
      const sat = hit.mark;
      const tokens =
        sat.node.totalTokens !== null
          ? ` · ${t("{tokens} tok", { tokens: formatCompactTokens(sat.node.totalTokens) })}`
          : "";
      return {
        id: sat.id,
        x: screenPt.x,
        y: screenPt.y,
        kicker: `${sat.providerLabel} · ${seatStateLabel(sat.state, t)}`,
        title: sat.label,
        meta: `${sat.activityLabel ?? seatStateLabel(sat.state, t)}${tokens}`,
        tone: sat.severity,
      };
    }
    if (hit.kind === "path") {
      return {
        id: hit.mark.id,
        x: screenPt.x,
        y: screenPt.y,
        kicker: t("Shared edit path"),
        title: hit.mark.path,
        meta: hit.mark.collision.seatTitles.join(" · "),
        tone: "attention",
      };
    }
    return {
      id: hit.mark.id,
      x: screenPt.x,
      y: screenPt.y,
      kicker: t("Additional subagents"),
      title: t("+{count} more subagents", { count: hit.mark.count }),
      meta: t("Click to inspect all seats"),
      tone: "active",
    };
  };

  const activateHit = (hit: ConstellationHit) => {
    const now = globalThis.performance?.now?.() ?? 0;
    const hitId = hit.mark.id;
    const prev = lastClickRef.current;
    const isDouble = prev !== null && prev.id === hitId && now - prev.atMs < 360;
    lastClickRef.current = { id: hitId, atMs: now };

    if (isDouble) {
      lastClickRef.current = null;
      if (hit.kind === "thread") {
        onOpenThread(hit.mark.threadId);
        return;
      }
      if (hit.kind === "seat") {
        onInspectSeat(hit.mark.node);
        return;
      }
    }

    if (hit.kind === "thread") {
      onSelect({ kind: "thread", threadId: hit.mark.threadId });
    } else if (hit.kind === "seat") {
      onSelect({ kind: "seat", threadId: hit.mark.threadId, taskId: hit.mark.taskId });
    } else if (hit.kind === "path") {
      onSelect({ kind: "path", threadId: hit.mark.threadId, path: hit.mark.path });
    } else {
      onSelect({ kind: "seats", threadId: hit.mark.threadId });
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const targetEl = event.target as HTMLElement;
    if (targetEl.closest("[data-constellation-chrome]")) return;
    if (targetEl.closest("[data-constellation-plate]")) return;
    if (!material && targetEl.closest("[data-star-id]")) return;

    const pt = toStagePoint(event.clientX, event.clientY);
    if (pt === null) return;
    if (material) {
      const world = screenToWorld(pt, camera);
      const hit = hitTestConstellation(scene, liveFrameRef.current, world, camera.zoom);
      if (hit !== null) {
        activateHit(hit);
        return;
      }
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: camera.panX,
      startPanY: camera.panY,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag !== null && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        drag.moved = true;
        setDragging(true);
        setTooltip(null);
      }
      if (drag.moved) {
        setManualCamera({
          zoom: camera.zoom,
          panX: drag.startPanX + dx,
          panY: drag.startPanY + dy,
        });
      }
      return;
    }
    if (!material) return;
    if ((event.target as HTMLElement).closest("[data-constellation-plate]")) return;
    const pt = toStagePoint(event.clientX, event.clientY);
    if (pt === null) return;
    const world = screenToWorld(pt, camera);
    const prevEnvelope = hoveredEnvelopeRef.current;
    const envelope = hoveredEnvelopeThreadId(scene, world);
    hoveredEnvelopeRef.current = envelope;
    if (prevEnvelope !== envelope) {
      startMotionLoopIfNeeded();
    }
    const hit = hitTestConstellation(scene, liveFrameRef.current, world, camera.zoom);
    const nextHoverId = hit?.mark.id ?? null;
    const nextHoverThread = hit?.mark.threadId ?? envelope;

    if (nextHoverId !== hoveredId) setHoveredId(nextHoverId);
    if (nextHoverThread !== hoveredThreadId) setHoveredThreadId(nextHoverThread);
    if (hit !== null && hit.mark.id !== selectedId) {
      const screenPos = worldToScreen(hit.point, camera);
      setTooltip(buildTooltip(hit, screenPos));
    } else if (tooltip !== null) {
      setTooltip(null);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (dragging) setDragging(false);
    if (!drag.moved) {
      onDismiss();
    }
  };

  const handlePointerLeave = () => {
    dragRef.current = null;
    if (dragging) setDragging(false);
    const hadEnvelope = hoveredEnvelopeRef.current !== null;
    hoveredEnvelopeRef.current = null;
    if (hadEnvelope) startMotionLoopIfNeeded();
    if (hoveredId !== null) setHoveredId(null);
    if (hoveredThreadId !== null) setHoveredThreadId(null);
    if (tooltip !== null) setTooltip(null);
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("[data-constellation-chrome]")) return;
    const pt = toStagePoint(event.clientX, event.clientY);
    if (pt === null) return;
    const factor = event.deltaY < 0 ? 1.12 : 0.89;
    const current = manualCamera ?? fitCamera;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, current.zoom * factor));
    if (Math.abs(nextZoom - current.zoom) < 0.001) return;
    const world = screenToWorld(pt, current);
    setManualCamera({
      zoom: nextZoom,
      panX: pt.x - world.x * nextZoom,
      panY: pt.y - world.y * nextZoom,
    });
  };

  const resetCamera = useCallback(() => setManualCamera(null), []);
  const cameraMoved = manualCamera !== null;

  /** Ensures a keyboard-focused mark is visible inside the viewport without scrolling the clipped stage. */
  const bringMarkIntoView = useCallback(
    (markId: string) => {
      const anchor = resolveMarkAnchor(scene, liveFrameRef.current, markId, camera.zoom);
      if (anchor === null) return;
      const screenPt = worldToScreen(anchor.point, camera);
      const pad = 64;
      let dx = 0;
      let dy = 0;
      if (screenPt.x < pad) dx = pad - screenPt.x;
      else if (screenPt.x > stageWidth - pad) dx = stageWidth - pad - screenPt.x;
      if (screenPt.y < pad) dy = pad - screenPt.y;
      else if (screenPt.y > stageHeight - pad) dy = stageHeight - pad - screenPt.y;
      if (dx !== 0 || dy !== 0) {
        setManualCamera({
          zoom: camera.zoom,
          panX: camera.panX + dx,
          panY: camera.panY + dy,
        });
      }
    },
    [camera, scene, stageHeight, stageWidth],
  );

  const order = scene.focusOrder;
  const rovingId =
    (focusId !== null && order.some((item) => item.id === focusId) ? focusId : null) ??
    (selectedId !== null && order.some((item) => item.id === selectedId) ? selectedId : null) ??
    order[0]?.id ??
    null;

  const registerItem = (id: string) => (el: HTMLButtonElement | null) => {
    if (el === null) itemRefs.current.delete(id);
    else itemRefs.current.set(id, el);
  };

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "0" && cameraMoved) {
      event.preventDefault();
      resetCamera();
      return;
    }
    if (rovingId === null) return;
    const next = nextFocusId(order, rovingId, event.key);
    if (next === null) return;
    event.preventDefault();
    setFocusId(next);
    itemRefs.current.get(next)?.focus({ preventScroll: true });
    bringMarkIntoView(next);
  };

  const frameForSvg = staticFrame;
  const svgSelectedAnchor =
    !material && selectedId !== null
      ? resolveMarkAnchor(scene, frameForSvg, selectedId, camera.zoom)
      : null;

  return (
    <div
      ref={stageRef}
      className="syn-star-stage"
      data-slot="constellation-field"
      data-render-tier={material ? "canvas" : "svg"}
      data-moving={allowMotion && scene.hasMovingSatellites ? "true" : "false"}
      data-dragging={dragging ? "true" : undefined}
      data-hovered-kind={hoveredId !== null ? hoveredId.split(":")[0] : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onWheel={handleWheel}
      onKeyDown={handleStageKeyDown}
    >
      {material ? (
        <>
          <canvas
            ref={backdropRef}
            className="syn-star-canvas syn-star-backdrop"
            data-slot="constellation-backdrop-canvas"
            aria-hidden="true"
          />
          <canvas
            ref={liveRef}
            className="syn-star-canvas syn-star-live"
            data-slot="constellation-live-canvas"
            aria-hidden="true"
          />
        </>
      ) : (
        <svg
          className="syn-star-svg"
          data-slot="constellation-svg-fallback"
          viewBox={`0 0 ${stageWidth} ${stageHeight}`}
          aria-hidden="true"
        >
          <g transform={`translate(${camera.panX} ${camera.panY}) scale(${camera.zoom})`}>
            {scene.repoLinks.map((link) => (
              <line
                key={link.id}
                x1={link.from.x}
                y1={link.from.y}
                x2={link.to.x}
                y2={link.to.y}
                className="syn-star-svg-repo-link"
              />
            ))}
            {frameForSvg.systems.map((liveSys, sysIndex) => {
              const sys = liveSys.mark;
              const isSelected = selectedThread === sys.threadId;
              const dimmed = selectedThread !== null && !isSelected;
              const logoUrl = projectLogoUrlsById.get(sys.projectId);
              const clipR = Math.max(4, sys.coreRadius - STAR_LOGO_CLIP_INSET);
              const logoBox = clipR * STAR_LOGO_BOX_RATIO;
              const logoClipId = `${svgClipPrefix}-star-logo-${sysIndex}`;
              return (
                <g
                  key={sys.id}
                  className="syn-star-svg-system"
                  data-severity={sys.severity}
                  data-dimmed={dimmed ? "true" : undefined}
                >
                  {sys.shellRadii.length === 0 ? (
                    <circle
                      cx={sys.center.x}
                      cy={sys.center.y}
                      r={sys.coronaRadius}
                      className="syn-star-svg-corona"
                    />
                  ) : (
                    sys.shellRadii.map((r) => (
                      <circle
                        key={r}
                        cx={sys.center.x}
                        cy={sys.center.y}
                        r={r}
                        className="syn-star-svg-orbit"
                      />
                    ))
                  )}
                  <circle
                    cx={sys.center.x}
                    cy={sys.center.y}
                    r={sys.coreRadius}
                    className="syn-star-svg-core"
                  />
                  {logoUrl !== undefined ? (
                    <>
                      <clipPath id={logoClipId}>
                        <circle cx={sys.center.x} cy={sys.center.y} r={clipR} />
                      </clipPath>
                      <image
                        href={logoUrl}
                        x={sys.center.x - logoBox / 2}
                        y={sys.center.y - logoBox / 2}
                        width={logoBox}
                        height={logoBox}
                        preserveAspectRatio="xMidYMid meet"
                        clipPath={`url(#${logoClipId})`}
                        data-slot="constellation-svg-logo"
                      />
                    </>
                  ) : (
                    <polygon
                      points={starPolygonPoints(
                        sys.center.x,
                        sys.center.y,
                        sys.coreRadius * 0.62,
                        sys.coreRadius * 0.21,
                      )}
                      className="syn-star-svg-emblem"
                    />
                  )}
                  {liveSys.collisions.map((chord) => (
                    <g key={chord.mark.id} className="syn-star-svg-collision-group">
                      {chord.segments.map((seg) => (
                        <path
                          key={`${seg.from.x}:${seg.from.y}:${seg.to.x}:${seg.to.y}`}
                          d={`M ${seg.from.x} ${seg.from.y} Q ${seg.control.x} ${seg.control.y} ${seg.to.x} ${seg.to.y}`}
                          className="syn-star-svg-collision"
                        />
                      ))}
                      <rect
                        x={chord.mid.x - 36}
                        y={chord.mid.y - 8}
                        width={72}
                        height={16}
                        rx={4}
                        className="syn-star-svg-collision-pill"
                      />
                      <text
                        x={chord.mid.x}
                        y={chord.mid.y + 3}
                        textAnchor="middle"
                        className="syn-star-svg-collision-label"
                      >
                        {paintLabels.sharedEdit}
                      </text>
                    </g>
                  ))}
                  {liveSys.satellites.map((liveSat) => {
                    const isAttention =
                      liveSat.mark.state === "needs_you" || liveSat.mark.state === "paused";
                    const isFailed = liveSat.mark.state === "failed";
                    const { x, y } = liveSat.point;
                    const r = liveSat.mark.parentSeatId !== null ? 4.5 : 6;
                    return (
                      <g
                        key={liveSat.mark.id}
                        className="syn-star-svg-sat"
                        data-state={liveSat.mark.state}
                      >
                        {isAttention ? (
                          <polygon
                            points={diamondPolygonPoints(x, y, 7)}
                            className="syn-star-svg-beacon"
                          />
                        ) : isFailed ? (
                          <>
                            <circle
                              cx={x}
                              cy={y}
                              r={r + 2.5}
                              className="syn-star-svg-failed-ring"
                            />
                            <circle cx={x} cy={y} r={r} className="syn-star-svg-failed-dot" />
                            <path
                              d={`M ${x - 3} ${y - 3} L ${x + 3} ${y + 3} M ${x + 3} ${y - 3} L ${x - 3} ${y + 3}`}
                              className="syn-star-svg-failed-x"
                            />
                          </>
                        ) : (
                          <circle
                            cx={x}
                            cy={y}
                            r={r}
                            style={{ fill: liveSat.mark.providerColorVar }}
                          />
                        )}
                      </g>
                    );
                  })}
                  {sys.overflow !== null ? (
                    <g className="syn-star-svg-overflow" data-slot="constellation-svg-overflow">
                      <rect
                        x={sys.overflow.point.x - 18}
                        y={sys.overflow.point.y - 10}
                        width={36}
                        height={20}
                        rx={5}
                        className="syn-star-svg-overflow-pill"
                      />
                      <text
                        x={sys.overflow.point.x}
                        y={sys.overflow.point.y + 3.5}
                        textAnchor="middle"
                        className="syn-star-svg-overflow-text"
                      >
                        +{sys.overflow.count}
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}
          </g>
          {svgSelectedAnchor !== null ? (
            <path
              d={svgBracketPath(
                worldToScreen(svgSelectedAnchor.point, camera),
                svgSelectedAnchor.half,
              )}
              className="syn-star-svg-bracket"
              data-slot="constellation-svg-bracket"
            />
          ) : null}
        </svg>
      )}

      {/* Semantic keyboard & assistive layer (handles roving focus, screen readers, and SVG clicks). */}
      <div
        className="syn-star-a11y-layer"
        role="region"
        aria-label={t(
          "Constellation star map. Arrow keys move between orchestrators and orbiting subagents.",
        )}
        data-pointer-mode={material ? "canvas" : "dom"}
      >
        {order.map((item) => {
          const isSelected = selectedId === item.id;
          let worldPt: StarPoint = { x: stageWidth / 2, y: stageHeight / 2 };
          const sys = scene.systems.find((entry) => entry.threadId === item.threadId);
          if (item.kind === "thread" && sys !== undefined) {
            worldPt = sys.center;
          } else if (item.kind === "seat") {
            worldPt = frameForSvg.satelliteById.get(item.id)?.point ?? worldPt;
          } else if (item.kind === "path") {
            worldPt = frameForSvg.collisionById.get(item.id)?.mid ?? worldPt;
          } else if (item.kind === "seats" && sys?.overflow != null) {
            worldPt = sys.overflow.point;
          }
          const screenPt = worldToScreen(worldPt, camera);
          return (
            <button
              key={item.id}
              ref={registerItem(item.id)}
              type="button"
              tabIndex={rovingId === item.id ? 0 : -1}
              className="syn-star-hit"
              data-star-id={item.id}
              data-star-kind={item.kind}
              aria-pressed={isSelected}
              aria-label={item.label}
              style={{ left: `${screenPt.x}px`, top: `${screenPt.y}px` }}
              onClick={() => onSelect(item.selection)}
              onDoubleClick={() => {
                if (item.kind === "thread") {
                  onOpenThread(item.threadId);
                } else if (item.kind === "seat") {
                  const sat = frameForSvg.satelliteById.get(item.id);
                  if (sat !== undefined) onInspectSeat(sat.mark.node);
                }
              }}
              onFocus={() => {
                setFocusId(item.id);
                setFocusedMarkId(item.id);
                focusedThreadRef.current = item.threadId;
                setHoveredId(item.id);
                setHoveredThreadId(item.threadId);
                startMotionLoopIfNeeded();
              }}
              onBlur={() => {
                focusedThreadRef.current = null;
                setFocusedMarkId((cur) => (cur === item.id ? null : cur));
                setHoveredId((cur) => (cur === item.id ? null : cur));
                setHoveredThreadId((cur) => (cur === item.threadId ? null : cur));
                startMotionLoopIfNeeded();
              }}
            />
          );
        })}
      </div>

      {/* Reused sidebar thread cards locked clear of each orchestrator's orbital envelope. */}
      <div className="syn-star-plates-layer" data-slot="constellation-plates">
        {scene.systems.map((sys) => {
          const plate = computeStarPlatePlacement(sys, camera, stageWidth, stageHeight);
          const isSystemSelected = selectedThread === sys.threadId;
          const isSystemHovered = hoveredThreadId === sys.threadId;
          const dimmed = selectedThread !== null && !isSystemSelected;
          const paneNumber = paneSlots[sys.threadId] ?? 0;
          const wrapperStyle: CSSProperties = {
            left: `${plate.x}px`,
            ...(plate.above
              ? {
                  bottom: `${Math.round(stageHeight - plate.anchorY)}px`,
                  transformOrigin: "bottom left",
                }
              : {
                  top: `${plate.anchorY}px`,
                  transformOrigin: "top left",
                }),
            width: `${STAR_PLATE_WIDTH}px`,
            ...(plate.scale < 1 ? { transform: `scale(${plate.scale})` } : {}),
          };
          return (
            <div
              key={sys.id}
              className="syn-star-plate-anchor"
              data-dimmed={dimmed ? "true" : undefined}
              data-elevated={isSystemSelected || isSystemHovered ? "true" : undefined}
              style={wrapperStyle}
            >
              <OrchestratorThreadCard
                system={sys.system}
                paneNumber={paneNumber}
                isSelected={isSystemSelected}
                isTraced={isSystemSelected}
                nowMs={nowMs}
                providerDriverByInstanceId={providerDriverByInstanceId}
                className="syn-star-plate-card w-full"
                slotName="constellation-plate"
                plateAttr={true}
                tabIndex={-1}
                ariaLabel={t("Select {title}", { title: sys.title })}
                onClick={() => onSelect({ kind: "thread", threadId: sys.threadId })}
                onDoubleClick={() => onOpenThread(sys.threadId)}
                onPointerEnter={() => {
                  hoveredEnvelopeRef.current = sys.threadId;
                  setHoveredId(sys.id);
                  setHoveredThreadId(sys.threadId);
                  setTooltip(null);
                  startMotionLoopIfNeeded();
                }}
                onPointerLeave={() => {
                  if (hoveredEnvelopeRef.current === sys.threadId) {
                    hoveredEnvelopeRef.current = null;
                    startMotionLoopIfNeeded();
                  }
                  setHoveredId((cur) => (cur === sys.id ? null : cur));
                  setHoveredThreadId((cur) => (cur === sys.threadId ? null : cur));
                }}
              />
            </div>
          );
        })}
      </div>

      {/* Hover telemetry tooltip (lightweight, opaque HUD card). */}
      {tooltip !== null ? (
        <div
          className="syn-star-tooltip"
          data-slot="constellation-tooltip"
          data-tone={tooltip.tone}
          role="tooltip"
          style={{
            left: `${Math.min(stageWidth - 236, Math.max(12, tooltip.x + 18))}px`,
            top: `${Math.min(stageHeight - 86, Math.max(12, tooltip.y - 26))}px`,
          }}
        >
          <div className="syn-star-tooltip-kicker">{tooltip.kicker}</div>
          <div className="syn-star-tooltip-title">{tooltip.title}</div>
          <div className="syn-star-tooltip-meta">{tooltip.meta}</div>
        </div>
      ) : null}

      {/* Minimal quiet bottom-left legend & optional unowned pill. */}
      <div className="syn-star-bottom-left" data-constellation-chrome="true">
        <div className="syn-star-legend" data-slot="constellation-legend" aria-hidden="true">
          <span className="syn-star-legend-item">
            <span className="syn-star-legend-glyph" data-kind="star">
              ✦
            </span>
            {t("Orchestrator")}
          </span>
          <span className="syn-star-legend-item">
            <span className="syn-star-legend-glyph" data-kind="orbit">
              ◉
            </span>
            {t("Active (orbiting)")}
          </span>
          <span className="syn-star-legend-item">
            <span className="syn-star-legend-glyph" data-kind="attention">
              ◈
            </span>
            {t("Needs you")}
          </span>
          <span className="syn-star-legend-item">
            <span className="syn-star-legend-glyph" data-kind="repo">
              ···
            </span>
            {t("Same repo")}
          </span>
        </div>
        {unownedCount > 0 && onSelectUnowned !== undefined ? (
          <button
            type="button"
            className="syn-star-unowned-pill"
            data-slot="constellation-unowned-pill"
            onClick={onSelectUnowned}
          >
            {t("Ownership unresolved · {count}", { count: unownedCount })}
          </button>
        ) : null}
      </div>

      {cameraMoved ? (
        <button
          type="button"
          className="syn-star-reset-view"
          data-slot="constellation-reset-view"
          data-constellation-chrome="true"
          onClick={resetCamera}
        >
          {t("Reset view")}
        </button>
      ) : null}
    </div>
  );
}

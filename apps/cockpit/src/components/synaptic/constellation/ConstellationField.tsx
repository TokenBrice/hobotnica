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
import {
  useDevicePixelRatio,
  useElementSizeWithRef,
  useObservedMeasurement,
} from "../../../state/useElementSize.ts";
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
  chamferedPolygonAttr,
  computeCollisionPillLayout,
  computeInspectorTetherRoute,
  computeRepoSightlineArc,
  computeSatelliteCalloutLayout,
  computeStarPlatePlacement,
  createStarPalette,
  isNarrowConstellationViewport,
  paintConstellationLive,
  paintStarfieldBackdrop,
  parseCssColor,
  resolveBackingScale,
  screenToWorld,
  subscribeNarrowConstellationViewport,
  worldToScreen,
  type CollisionPillLayout,
  type StarCamera,
  type StarCoreLogo,
  type StarPaintLabels,
  type StarPalette,
  type StarPaletteTokens,
  type StarRgb,
  type StarScreenRect,
} from "./constellationPainter.ts";
import {
  advanceOrbitalOffsets,
  buildConstellationScene,
  computeFitCamera,
  evaluateOrbitalFrame,
  hitTestConstellation,
  hoveredEnvelopeThreadId,
  isDenseSwarmSystem,
  rebaseOrbitalOffsets,
  resolveMarkAnchor,
  resolveSelectedMarkId,
  seatStateLabel,
  selectionThreadId,
  threadStatusLabel,
  type CollisionPillHitTarget,
  type ConstellationFocusItem,
  type ConstellationHit,
  type ConstellationScene,
  type ConstellationSelection,
  type OrbitalFrame,
  type StarPoint,
  type StarSystemMark,
} from "./constellationScene.ts";

const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

const MIN_ZOOM = 0.42;
const MAX_ZOOM = 2.2;
const DRAG_THRESHOLD_PX = 5;
const ZOOM_STEP_IN = 1.12;
const ZOOM_STEP_OUT = 0.89;
/** One mouse-wheel notch (about 100 px) zooms a full step; finer deltas zoom proportionally. */
const WHEEL_ZOOM_PER_PX = Math.log(ZOOM_STEP_IN) / 100;
/** Browsers report a trackpad pinch as Ctrl+wheel with deltas that are hundredths of a log scale. */
const PINCH_ZOOM_PER_PX = 0.01;
const WHEEL_LINE_PX = 40;

function wheelZoomFactor(
  { deltaY, deltaMode, ctrlKey }: ReactWheelEvent<HTMLDivElement>,
  pagePx: number,
): number {
  const px = deltaY * (deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? pagePx : 1);
  const factor = Math.exp(-px * (ctrlKey ? PINCH_ZOOM_PER_PX : WHEEL_ZOOM_PER_PX));
  return Math.max(ZOOM_STEP_OUT, Math.min(ZOOM_STEP_IN, factor));
}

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

function svgTargetCrosshairPath(center: StarPoint, half: number): string {
  const inner = half + 2;
  const outer = half + 8;
  const { x, y } = center;
  return [
    `M ${x} ${y - outer} V ${y - inner}`,
    `M ${x + inner} ${y} H ${x + outer}`,
    `M ${x} ${y + inner} V ${y + outer}`,
    `M ${x - outer} ${y} H ${x - inner}`,
  ].join(" ");
}

function svgCoreCrosshairPath(center: StarPoint, coreRadius: number): string {
  const r0 = coreRadius + 3;
  const r1 = coreRadius + 8;
  const { x, y } = center;
  return [
    `M ${x} ${y - r1} V ${y - r0}`,
    `M ${x + r0} ${y} H ${x + r1}`,
    `M ${x} ${y + r0} V ${y + r1}`,
    `M ${x - r1} ${y} H ${x - r0}`,
  ].join(" ");
}

function sameScreenRects(
  left: ReadonlyArray<StarScreenRect>,
  right: ReadonlyArray<StarScreenRect>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      Math.abs(a.x - b.x) > 0.5 ||
      Math.abs(a.y - b.y) > 0.5 ||
      Math.abs(a.w - b.w) > 0.5 ||
      Math.abs(a.h - b.h) > 0.5
    ) {
      return false;
    }
  }
  return true;
}

interface HoverTooltipAnchor {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

interface HoverTooltipCopy {
  readonly kicker: string;
  readonly title: string;
  readonly meta: string;
  readonly tone: "active" | "attention" | "failed" | "quiet";
}

interface HoverBasis {
  readonly scene: ConstellationScene;
  readonly staticFrame: OrbitalFrame;
  readonly camera: StarCamera;
}

function isMarkStationary(markId: string, before: HoverBasis, after: HoverBasis): boolean {
  const [from, to] = [before, after].map(({ scene, staticFrame, camera }) => {
    const anchor = resolveMarkAnchor(scene, staticFrame, markId, camera.zoom);
    return anchor === null ? null : worldToScreen(anchor.point, camera);
  });
  return !!from && !!to && Math.hypot(to.x - from.x, to.y - from.y) <= 0.5;
}

function markBelongsTo(sys: StarSystemMark, markId: string): boolean {
  return (
    sys.id === markId ||
    sys.overflow?.id === markId ||
    sys.overflowCollision?.id === markId ||
    sys.satellites.some((entry) => entry.id === markId) ||
    sys.collisions.some((entry) => entry.id === markId)
  );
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
const EMPTY_PLATE_RECTS: ReadonlyArray<StarScreenRect> = [];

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
  readonly inspectorPortEdge?: "left" | "top";
  readonly unownedCount?: number;
  readonly onSelectUnowned?: () => void;
  /** Optional explicit per-system satellite budget override (primarily for tests). */
  readonly seatBudgetPerSystem?: number | undefined;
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
  inspectorPortEdge,
  unownedCount = 0,
  onSelectUnowned,
  seatBudgetPerSystem,
}: ConstellationFieldProps) {
  const t = useT("constellation");
  const svgClipPrefix = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef<HTMLCanvasElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const plateRefs = useRef(new Map<string, HTMLDivElement>());
  const pixelRatio = useDevicePixelRatio();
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
  const narrowViewport = useSyncExternalStore(
    subscribeNarrowConstellationViewport,
    isNarrowConstellationViewport,
    () => false,
  );
  const effectivePortEdge: "left" | "top" = inspectorPortEdge ?? (narrowViewport ? "top" : "left");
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
  const [tooltip, setTooltip] = useState<HoverTooltipAnchor | null>(null);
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
        ...(seatBudgetPerSystem !== undefined ? { seatBudgetPerSystem } : {}),
        t,
      }),
    [seatBudgetPerSystem, selection, stageHeight, stageWidth, systems, t],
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
      moreUrgent: (count) => t("+{count} urgent", { count }),
    }),
    [t],
  );

  // Mutable animation refs keep orbital motion at 60fps with zero React re-renders per frame.
  const angleOffsetsRef = useRef<Map<string, number>>(new Map());
  const brakeByThreadRef = useRef<Map<string, number>>(new Map());
  const overdriveTimeSecRef = useRef(0);
  const hoveredEnvelopeRef = useRef<string | null>(null);
  const focusedThreadRef = useRef<string | null>(null);
  const staticFrame = useMemo(() => evaluateOrbitalFrame(scene, EMPTY_OFFSETS), [scene]);
  const liveFrameRef = useRef(staticFrame);

  // A rebuilt scene or camera can move or drop the hovered mark with no pointer event to report it.
  const [hoverBasis, setHoverBasis] = useState({ scene, staticFrame, camera });
  if (hoverBasis.scene !== scene || hoverBasis.camera !== camera) {
    setHoverBasis({ scene, staticFrame, camera });
    if (
      tooltip !== null &&
      !isMarkStationary(tooltip.id, hoverBasis, { scene, staticFrame, camera })
    )
      setTooltip(null);
    if (
      hoveredId !== null &&
      resolveMarkAnchor(scene, staticFrame, hoveredId, camera.zoom) === null
    ) {
      setHoveredId(null);
    }
    if (hoveredThreadId !== null && !scene.systems.some((sys) => sys.threadId === hoveredThreadId))
      setHoveredThreadId(null);
  }
  const visibleEffectsRef = useRef(false);
  const visibleOrbits = useMemo(
    () =>
      scene.systems.filter((sys) => {
        if (sys.activeOrbitCount === 0) return false;
        const { x, y } = worldToScreen(sys.center, camera);
        return (
          Math.hypot(Math.max(0, -x, x - stageWidth), Math.max(0, -y, y - stageHeight)) <=
          sys.envelopeRadius * camera.zoom
        );
      }),
    [scene, camera, stageWidth, stageHeight],
  );
  const livePillLayoutRef = useRef<{
    readonly frame: OrbitalFrame;
    readonly camera: StarCamera;
    readonly plateRects: ReadonlyArray<StarScreenRect>;
    readonly sharedEdit: string;
    readonly width: number;
    readonly height: number;
    readonly layout: CollisionPillLayout;
  } | null>(null);
  const paletteCacheRef = useRef<{ readonly key: string; readonly palette: StarPalette } | null>(
    null,
  );
  const backdropKeyRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const hoverFrameRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<StarPoint | null>(null);
  const cancelHover = useCallback(() => {
    if (hoverFrameRef.current !== null) cancelAnimationFrame(hoverFrameRef.current);
    hoverFrameRef.current = null;
    pendingHoverRef.current = null;
  }, []);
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

  const measurePlateRects = useCallback((): ReadonlyArray<StarScreenRect> => {
    const stageEl = stageRef.current;
    const stageRect = stageEl?.getBoundingClientRect() ?? null;
    const hasStageBox = stageRect !== null && stageRect.width > 0 && stageRect.height > 0;
    return scene.systems.map((sys) => {
      if (hasStageBox) {
        const el = plateRefs.current.get(sys.id);
        if (el !== undefined) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            return {
              x: r.left - stageRect.left,
              y: r.top - stageRect.top,
              w: r.width,
              h: r.height,
            };
          }
        }
      }
      const fallback = computeStarPlatePlacement(sys, camera, stageWidth, stageHeight);
      return { x: fallback.x, y: fallback.y, w: fallback.width, h: fallback.height };
    });
  }, [camera, scene.systems, stageHeight, stageWidth]);

  const plateResetKey = `${stageWidth}x${stageHeight}|${camera.panX.toFixed(1)},${camera.panY.toFixed(1)},${camera.zoom.toFixed(3)}|${scene.systems.map((sys) => sys.id).join(",")}`;
  const plateTargets = useCallback(() => [stageRef.current, ...plateRefs.current.values()], []);
  const measuredPlateRects = useObservedMeasurement<ReadonlyArray<StarScreenRect>>({
    enabled: scene.systems.length > 0,
    resetKey: plateResetKey,
    initialValue: EMPTY_PLATE_RECTS,
    measure: measurePlateRects,
    equals: sameScreenRects,
    targets: plateTargets,
  });

  const resolvedPlateRects = useMemo<ReadonlyArray<StarScreenRect>>(() => {
    if (measuredPlateRects.length === scene.systems.length && measuredPlateRects.length > 0) {
      return measuredPlateRects;
    }
    return scene.systems.map((sys) => {
      const plate = computeStarPlatePlacement(sys, camera, stageWidth, stageHeight);
      return { x: plate.x, y: plate.y, w: plate.width, h: plate.height };
    });
  }, [camera, measuredPlateRects, scene.systems, stageHeight, stageWidth]);

  const latestPropsRef = useRef({
    scene,
    visibleOrbits,
    pixelRatio,
    camera,
    rich,
    selectedId,
    selectedThread,
    focusedMarkId,
    hoveredId,
    hoveredThreadId,
    inspectorPort,
    inspectorPortEdge: effectivePortEdge,
    paintLabels,
    projectLogosById,
    plateRects: resolvedPlateRects,
    stageWidth,
    stageHeight,
    themeKey,
    allowMotion,
    selectionKind: selection?.kind ?? null,
  });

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
    const dpr = resolveBackingScale(w, h, latestPropsRef.current.pixelRatio);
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
      const dpr = resolveBackingScale(props.stageWidth, props.stageHeight, props.pixelRatio);
      const backingW = Math.round(props.stageWidth * dpr);
      const backingH = Math.round(props.stageHeight * dpr);
      fitCanvas(canvas, backingW, backingH);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const measureCtxText = (text: string, font: string): number => {
        ctx.font = font;
        return ctx.measureText(text).width;
      };
      const pillLayout = computeCollisionPillLayout(
        frame,
        props.camera,
        props.stageWidth,
        props.stageHeight,
        props.paintLabels.sharedEdit,
        props.plateRects,
        measureCtxText,
      );
      livePillLayoutRef.current = {
        frame,
        camera: props.camera,
        plateRects: props.plateRects,
        sharedEdit: props.paintLabels.sharedEdit,
        width: props.stageWidth,
        height: props.stageHeight,
        layout: pillLayout,
      };
      visibleEffectsRef.current = paintConstellationLive(
        ctx,
        props.stageWidth,
        props.stageHeight,
        props.scene,
        frame,
        {
          palette: resolvePalette(),
          rich: props.rich,
          camera: props.camera,
          selectedId: props.selectedId,
          selectedThreadId: props.selectedThread,
          focusedId: props.focusedMarkId,
          hoveredId: props.hoveredId,
          hoveredThreadId: props.hoveredThreadId,
          inspectorPort: props.inspectorPort,
          inspectorPortEdge: props.inspectorPortEdge,
          labels: props.paintLabels,
          projectLogos: props.projectLogosById,
          plateRects: props.plateRects,
          collisionPillLayout: pillLayout,
          timeSec: overdriveTimeSecRef.current,
        },
      );
      return true;
    },
    [resolvePalette],
  );

  /** Determines whether any moving system is unbraked, easing, or an Overdrive effect is active. */
  const hasActiveKinematics = useCallback((): boolean => {
    const current = latestPropsRef.current;
    if (!current.allowMotion) return false;
    if (visibleEffectsRef.current) return true;
    if (!current.scene.hasMovingSatellites) return false;
    const brakes = brakeByThreadRef.current;
    const selectedBrakeThread =
      current.selectionKind === "seat" || current.selectionKind === "path"
        ? current.selectedThread
        : null;
    for (const sys of current.visibleOrbits) {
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
      if (!hasActiveKinematics()) {
        lastTickMsRef.current = null;
        return;
      }
      const prevMs = lastTickMsRef.current ?? nowMs;
      lastTickMsRef.current = nowMs;
      const dt = Math.max(0, Math.min(0.05, (nowMs - prevMs) / 1000));
      if (current.rich) {
        overdriveTimeSecRef.current += dt;
      }

      const brakes = brakeByThreadRef.current;
      const selectedBrakeThread =
        current.selectionKind === "seat" || current.selectionKind === "path"
          ? current.selectedThread
          : null;
      let anyEasing = false;
      let anyMoving = false;
      for (const sys of current.visibleOrbits) {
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
      if (anyMoving || anyEasing || visibleEffectsRef.current) {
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
      cancelHover();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastTickMsRef.current = null;
      backdropKeyRef.current = null;
      paletteCacheRef.current = null;
    },
    [cancelHover],
  );

  // Synchronous initial/invalidation paint + motion-gated RAF loop (0% CPU when idle/braked/hidden/stealth).
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs dual-canvas backing stores and drives orbital RAF strictly while satellites move
  useLayoutEffect(() => {
    if (
      !visible ||
      latestPropsRef.current.scene !== scene ||
      latestPropsRef.current.camera !== camera
    ) {
      cancelHover();
    }
    latestPropsRef.current = {
      scene,
      visibleOrbits,
      pixelRatio,
      camera,
      rich,
      selectedId,
      selectedThread,
      focusedMarkId,
      hoveredId,
      hoveredThreadId,
      inspectorPort,
      inspectorPortEdge: effectivePortEdge,
      paintLabels,
      projectLogosById,
      plateRects: resolvedPlateRects,
      stageWidth,
      stageHeight,
      themeKey,
      allowMotion,
      selectionKind: selection?.kind ?? null,
    };

    // Offscreen systems keep their brake while the camera pans; removed or settled ones drop it.
    const orbiting = new Set(
      scene.systems.filter((sys) => sys.activeOrbitCount > 0).map((sys) => sys.threadId),
    );
    for (const threadId of brakeByThreadRef.current.keys()) {
      if (!orbiting.has(threadId)) brakeByThreadRef.current.delete(threadId);
    }
    if (!scene.systems.some((sys) => sys.threadId === hoveredEnvelopeRef.current)) {
      hoveredEnvelopeRef.current = null;
    }
    angleOffsetsRef.current = rebaseOrbitalOffsets(scene, angleOffsetsRef.current);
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
    cancelHover,
    visibleOrbits,
    pixelRatio,
    camera,
    effectivePortEdge,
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
    resolvedPlateRects,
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

  const tooltipCopyFor = (markId: string): HoverTooltipCopy | null => {
    const sys = scene.systems.find((entry) => markBelongsTo(entry, markId));
    if (sys === undefined) return null;
    if (sys.id === markId) {
      const countLabel =
        sys.system.agents.length === 1
          ? t("{count} subagent", { count: 1 })
          : t("{count} subagents", { count: sys.system.agents.length });
      return {
        kicker: sys.projectTitle,
        title: sys.title,
        meta: `${threadStatusLabel(sys.system.thread, t)} · ${countLabel}`,
        tone: sys.severity,
      };
    }
    const sat = sys.satellites.find((entry) => entry.id === markId);
    if (sat !== undefined) {
      const tokens =
        sat.node.totalTokens !== null
          ? ` · ${t("{tokens} tok", { tokens: formatCompactTokens(sat.node.totalTokens) })}`
          : "";
      return {
        kicker: `${sat.providerLabel} · ${seatStateLabel(sat.state, t)}`,
        title: sat.label,
        meta: `${sat.activityLabel ?? seatStateLabel(sat.state, t)}${tokens}`,
        tone: sat.severity,
      };
    }
    const collision = sys.collisions.find((entry) => entry.id === markId);
    if (collision !== undefined) {
      return {
        kicker: t("Shared edit path"),
        title: collision.path,
        meta: collision.collision.seatTitles.join(" · "),
        tone: "attention",
      };
    }
    if (sys.overflowCollision?.id === markId) {
      const { collisionCount, primaryCollision, primaryPath } = sys.overflowCollision;
      const extra = collisionCount > 1 ? ` (+${collisionCount - 1})` : "";
      return {
        kicker: t("Shared edit in overflow"),
        title: `${primaryPath}${extra}`,
        meta: primaryCollision.seatTitles.join(" · "),
        tone: "attention",
      };
    }
    if (sys.overflow?.id !== markId) return null;
    return {
      kicker: t("Additional subagents"),
      title: t("+{count} more subagents", { count: sys.overflow.count }),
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
    } else if (hit.kind === "overflow-collision") {
      onSelect({ kind: "overflow-collisions", threadId: hit.mark.threadId });
    } else {
      onSelect({ kind: "seats", threadId: hit.mark.threadId });
    }
  };

  const resolveLiveCollisionPillHits = (
    frame: OrbitalFrame,
    cam: StarCamera,
  ): ReadonlyArray<CollisionPillHitTarget> => {
    const cached = livePillLayoutRef.current;
    let layout: CollisionPillLayout;
    if (
      cached !== null &&
      cached.frame === frame &&
      cached.camera === cam &&
      cached.plateRects === resolvedPlateRects &&
      cached.sharedEdit === paintLabels.sharedEdit &&
      cached.width === stageWidth &&
      cached.height === stageHeight
    ) {
      layout = cached.layout;
    } else {
      const ctx = liveRef.current?.getContext("2d") ?? null;
      const measureCtxText =
        ctx !== null
          ? (text: string, font: string): number => {
              ctx.font = font;
              return ctx.measureText(text).width;
            }
          : undefined;
      layout = computeCollisionPillLayout(
        frame,
        cam,
        stageWidth,
        stageHeight,
        paintLabels.sharedEdit,
        resolvedPlateRects,
        measureCtxText,
      );
      livePillLayoutRef.current = {
        frame,
        camera: cam,
        plateRects: resolvedPlateRects,
        sharedEdit: paintLabels.sharedEdit,
        width: stageWidth,
        height: stageHeight,
        layout,
      };
    }
    return layout.pills.map((pill) => ({
      mark: pill.mark,
      rect: pill.rect,
      centerWorld: screenToWorld(
        { x: pill.rect.x + pill.rect.w / 2, y: pill.rect.y + pill.rect.h / 2 },
        cam,
      ),
    }));
  };

  const svgCollisionPillLayout = useMemo<CollisionPillLayout | null>(() => {
    if (material) return null;
    return computeCollisionPillLayout(
      staticFrame,
      camera,
      stageWidth,
      stageHeight,
      paintLabels.sharedEdit,
      resolvedPlateRects,
    );
  }, [
    camera,
    material,
    paintLabels.sharedEdit,
    resolvedPlateRects,
    stageHeight,
    stageWidth,
    staticFrame,
  ]);

  const svgCollisionPillHits = useMemo<ReadonlyArray<CollisionPillHitTarget>>(() => {
    if (svgCollisionPillLayout === null) return [];
    return svgCollisionPillLayout.pills.map((pill) => ({
      mark: pill.mark,
      rect: pill.rect,
      centerWorld: screenToWorld(
        { x: pill.rect.x + pill.rect.w / 2, y: pill.rect.y + pill.rect.h / 2 },
        camera,
      ),
    }));
  }, [camera, svgCollisionPillLayout]);

  const hitTestStagePoint = (pt: StarPoint): ConstellationHit | null => {
    const activeFrame = material ? liveFrameRef.current : staticFrame;
    const world = screenToWorld(pt, camera);
    const collisionPillRects = material
      ? resolveLiveCollisionPillHits(activeFrame, camera)
      : svgCollisionPillHits;
    return hitTestConstellation(scene, activeFrame, world, camera.zoom, {
      screenPoint: pt,
      collisionPillRects,
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    cancelHover();
    const targetEl = event.target as HTMLElement;
    if (targetEl.closest("[data-constellation-chrome]")) return;
    if (targetEl.closest("[data-constellation-plate]")) return;

    const pt = toStagePoint(event.clientX, event.clientY);
    if (pt === null) return;
    const hit = hitTestStagePoint(pt);
    if (hit !== null) {
      activateHit(hit);
      return;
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

  const flushHover = () => {
    hoverFrameRef.current = null;
    const pending = pendingHoverRef.current;
    pendingHoverRef.current = null;
    if (!pending) return;
    const pt = toStagePoint(pending.x, pending.y);
    if (pt === null) return;
    const world = screenToWorld(pt, camera);
    const envelope = hoveredEnvelopeThreadId(scene, world);
    if (material) {
      const prevEnvelope = hoveredEnvelopeRef.current;
      hoveredEnvelopeRef.current = envelope;
      if (prevEnvelope !== envelope) {
        startMotionLoopIfNeeded();
      }
    }
    const hit = hitTestStagePoint(pt);
    const nextHoverId = hit?.mark.id ?? null;
    const nextHoverThread = hit?.mark.threadId ?? envelope;

    if (nextHoverId !== hoveredId) setHoveredId(nextHoverId);
    if (nextHoverThread !== hoveredThreadId) setHoveredThreadId(nextHoverThread);
    if (hit !== null && hit.mark.id !== selectedId) {
      const screenPos = worldToScreen(hit.point, camera);
      if (tooltip?.id !== hit.mark.id || tooltip.x !== screenPos.x || tooltip.y !== screenPos.y) {
        setTooltip({ id: hit.mark.id, x: screenPos.x, y: screenPos.y });
      }
    } else if (tooltip !== null) {
      setTooltip(null);
    }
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
    const targetEl = event.target as HTMLElement;
    if (targetEl.closest("[data-constellation-chrome], [data-constellation-plate]")) {
      cancelHover();
      return;
    }
    pendingHoverRef.current = { x: event.clientX, y: event.clientY };
    hoverFrameRef.current ??= requestAnimationFrame(flushHover);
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

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    cancelHover();
    dragRef.current = null;
    setDragging(false);
  };

  const handlePointerLeave = () => {
    cancelHover();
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
    if (event.deltaY === 0) return;
    if ((event.target as HTMLElement).closest("[data-constellation-chrome]")) return;
    const pt = toStagePoint(event.clientX, event.clientY);
    if (pt === null) return;
    const current = manualCamera ?? fitCamera;
    const nextZoom = Math.max(
      MIN_ZOOM,
      Math.min(MAX_ZOOM, current.zoom * wheelZoomFactor(event, stageHeight)),
    );
    if (nextZoom === current.zoom) return;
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
      const activeFrame = material ? liveFrameRef.current : staticFrame;
      const anchor = resolveMarkAnchor(scene, activeFrame, markId, camera.zoom);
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
    [camera, material, scene, stageHeight, stageWidth, staticFrame],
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

  const registerPlate = (id: string) => (el: HTMLDivElement | null) => {
    if (el === null) plateRefs.current.delete(id);
    else plateRefs.current.set(id, el);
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
  const svgSelectedScreen =
    svgSelectedAnchor !== null ? worldToScreen(svgSelectedAnchor.point, camera) : null;

  const svgCollisionPills = useMemo(() => {
    if (svgCollisionPillLayout === null) return [];
    return svgCollisionPillLayout.pills.map((pill) => ({
      id: pill.id,
      dimmed: selectedThread !== null && selectedThread !== pill.threadId,
      selected: selectedId === pill.id,
      midScreen: pill.midScreen,
      rect: pill.rect,
      pathText: pill.pathText,
    }));
  }, [selectedId, selectedThread, svgCollisionPillLayout]);

  const { callouts: svgSatelliteCallouts, urgentBadges: svgUrgentBadges } = useMemo(() => {
    if (material || svgCollisionPillLayout === null) {
      return { callouts: [], urgentBadges: [] };
    }
    return computeSatelliteCalloutLayout(
      scene,
      frameForSvg,
      camera,
      stageWidth,
      stageHeight,
      svgCollisionPillLayout,
      {
        selectedId,
        selectedThreadId: selectedThread,
        focusedId: focusedMarkId,
        hoveredId,
        hoveredThreadId,
        labels: paintLabels,
      },
    );
  }, [
    camera,
    focusedMarkId,
    frameForSvg,
    hoveredId,
    hoveredThreadId,
    material,
    paintLabels,
    scene,
    selectedId,
    selectedThread,
    stageHeight,
    stageWidth,
    svgCollisionPillLayout,
  ]);

  const svgTetherRoute = useMemo(() => {
    if (
      material ||
      svgSelectedAnchor === null ||
      svgSelectedScreen === null ||
      inspectorPort === null
    ) {
      return null;
    }
    return computeInspectorTetherRoute(
      svgSelectedScreen,
      svgSelectedAnchor.half,
      inspectorPort,
      resolvedPlateRects,
      stageWidth,
      stageHeight,
      effectivePortEdge,
    );
  }, [
    effectivePortEdge,
    inspectorPort,
    material,
    resolvedPlateRects,
    stageHeight,
    stageWidth,
    svgSelectedAnchor,
    svgSelectedScreen,
  ]);

  const svgSystemByThread = useMemo(
    () => new Map(scene.systems.map((sys) => [sys.threadId, sys])),
    [scene.systems],
  );
  const tooltipCopy = tooltip === null ? null : tooltipCopyFor(tooltip.id);
  const blueprintGridId = `${svgClipPrefix}-blueprint-grid`;
  const collisionHatchId = `${svgClipPrefix}-collision-hatch`;

  return (
    <div
      ref={stageRef}
      className="syn-star-stage"
      data-slot="constellation-field"
      data-render-tier={material ? "canvas" : "svg"}
      data-moving={allowMotion && visibleOrbits.length > 0 ? "true" : "false"}
      data-dragging={dragging ? "true" : undefined}
      data-hovered-kind={hoveredId !== null ? hoveredId.split(":")[0] : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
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
          <defs>
            <pattern
              id={blueprintGridId}
              width={48}
              height={48}
              patternUnits="userSpaceOnUse"
              data-slot="constellation-svg-blueprint-pattern"
            >
              <path d="M 48 0 L 0 0 0 48" className="syn-star-svg-grid-line" />
              <path d="M -3 0 H 3 M 0 -3 V 3" className="syn-star-svg-grid-cross" />
            </pattern>
            <pattern
              id={collisionHatchId}
              width={6}
              height={6}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
              data-slot="constellation-svg-collision-hatch"
            >
              <rect width={6} height={6} className="syn-star-svg-hatch-bg" />
              <line x1={0} y1={0} x2={0} y2={6} className="syn-star-svg-hatch-line" />
              <line x1={3} y1={0} x2={3} y2={6} className="syn-star-svg-hatch-accent" />
            </pattern>
          </defs>
          <rect
            x={0}
            y={0}
            width={stageWidth}
            height={stageHeight}
            fill={`url(#${blueprintGridId})`}
            className="syn-star-svg-blueprint-bg"
          />
          <g transform={`translate(${camera.panX} ${camera.panY}) scale(${camera.zoom})`}>
            {scene.repoLinks.map((link) => {
              const fromSys = svgSystemByThread.get(link.fromThreadId);
              const toSys = svgSystemByThread.get(link.toThreadId);
              if (fromSys === undefined || toSys === undefined) return null;
              const arc = computeRepoSightlineArc(link, fromSys.coreRadius, toSys.coreRadius);
              if (arc === null) return null;
              return (
                <g key={link.id} className="syn-star-svg-repo-group">
                  <path d={arc.arcPath} className="syn-star-svg-repo-link" />
                  <path d={arc.chevronPath} className="syn-star-svg-repo-chevron" />
                </g>
              );
            })}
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
                    sys.shellRadii.map((r, shellIndex) => (
                      <circle
                        key={r}
                        cx={sys.center.x}
                        cy={sys.center.y}
                        r={r}
                        className="syn-star-svg-orbit"
                        data-ring-tier={shellIndex === 0 ? "inner" : "outer"}
                      />
                    ))
                  )}
                  <path
                    d={svgCoreCrosshairPath(sys.center, sys.coreRadius)}
                    className="syn-star-svg-crosshair"
                  />
                  <circle
                    cx={sys.center.x}
                    cy={sys.center.y}
                    r={sys.coreRadius}
                    className="syn-star-svg-core"
                    data-selected={isSelected ? "true" : undefined}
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
                      {chord.segments.map((seg) => {
                        const segD = `M ${seg.from.x} ${seg.from.y} Q ${seg.control.x} ${seg.control.y} ${seg.to.x} ${seg.to.y}`;
                        return (
                          <g key={`${seg.from.x}:${seg.from.y}:${seg.to.x}:${seg.to.y}`}>
                            <path d={segD} className="syn-star-svg-collision-outer" />
                            <path d={segD} className="syn-star-svg-collision" />
                          </g>
                        );
                      })}
                    </g>
                  ))}
                  {liveSys.satellites.map((liveSat) => {
                    const denseSwarm = isDenseSwarmSystem(sys.satellites.length);
                    const isAttention =
                      liveSat.mark.state === "needs_you" || liveSat.mark.state === "paused";
                    const isFailed = liveSat.mark.state === "failed";
                    const { x, y } = liveSat.point;
                    const r =
                      liveSat.mark.parentSeatId !== null
                        ? denseSwarm
                          ? 3.5
                          : 4.5
                        : denseSwarm
                          ? 4.5
                          : 6;
                    const xR = denseSwarm ? 2.2 : 3;
                    return (
                      <g
                        key={liveSat.mark.id}
                        className="syn-star-svg-sat"
                        data-state={liveSat.mark.state}
                      >
                        {liveSat.mark.parentSeatId !== null ? (
                          <circle
                            cx={liveSat.center.x}
                            cy={liveSat.center.y}
                            r={liveSat.mark.orbitRadius}
                            className="syn-star-svg-moon-orbit"
                          />
                        ) : null}
                        {isAttention ? (
                          <polygon
                            points={diamondPolygonPoints(x, y, denseSwarm ? 5.5 : 7)}
                            className="syn-star-svg-beacon"
                          />
                        ) : isFailed ? (
                          <>
                            <circle
                              cx={x}
                              cy={y}
                              r={r + (denseSwarm ? 2 : 2.5)}
                              className="syn-star-svg-failed-ring"
                            />
                            <circle cx={x} cy={y} r={r} className="syn-star-svg-failed-dot" />
                            <path
                              d={`M ${x - xR} ${y - xR} L ${x + xR} ${y + xR} M ${x + xR} ${y - xR} L ${x - xR} ${y + xR}`}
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
                  {sys.overflowCollision !== null ? (
                    <g
                      className="syn-star-svg-overflow-collision"
                      data-slot="constellation-svg-overflow-collision"
                      data-collision-count={sys.overflowCollision.collisionCount}
                    >
                      <polygon
                        points={chamferedPolygonAttr(
                          sys.overflowCollision.point.x - 13,
                          sys.overflowCollision.point.y - 9,
                          26,
                          18,
                          4,
                        )}
                        fill={`url(#${collisionHatchId})`}
                        className="syn-star-svg-overflow-collision-pill"
                      />
                      <text
                        x={sys.overflowCollision.point.x}
                        y={sys.overflowCollision.point.y + 3.5}
                        textAnchor="middle"
                        className="syn-star-svg-overflow-collision-text"
                      >
                        !{sys.overflowCollision.collisionCount}
                      </text>
                    </g>
                  ) : null}
                  {sys.overflow !== null ? (
                    <g
                      className="syn-star-svg-overflow"
                      data-slot="constellation-svg-overflow"
                      data-has-collision={sys.overflowCollision !== null ? "true" : undefined}
                    >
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
          {svgCollisionPills.map((pill) => {
            const cx = pill.rect.x + pill.rect.w / 2;
            const cy = pill.rect.y + pill.rect.h / 2;
            const shifted = Math.hypot(cx - pill.midScreen.x, cy - pill.midScreen.y) > 8;
            return (
              <g
                key={pill.id}
                className="syn-star-svg-collision-pill-group"
                data-dimmed={pill.dimmed ? "true" : undefined}
                data-selected={pill.selected ? "true" : undefined}
              >
                {shifted ? (
                  <line
                    x1={pill.midScreen.x}
                    y1={pill.midScreen.y}
                    x2={cx}
                    y2={cy}
                    className="syn-star-svg-collision-leader"
                  />
                ) : null}
                <polygon
                  points={chamferedPolygonAttr(
                    pill.rect.x,
                    pill.rect.y,
                    pill.rect.w,
                    pill.rect.h,
                    5,
                  )}
                  fill={`url(#${collisionHatchId})`}
                  className="syn-star-svg-collision-pill"
                  data-slot="constellation-svg-collision-pill"
                />
                <text
                  x={cx}
                  y={pill.rect.y + 10}
                  textAnchor="middle"
                  className="syn-star-svg-collision-label"
                >
                  {paintLabels.sharedEdit}
                </text>
                <text
                  x={cx}
                  y={pill.rect.y + 21}
                  textAnchor="middle"
                  className="syn-star-svg-collision-path"
                >
                  {pill.pathText}
                </text>
              </g>
            );
          })}
          {svgSatelliteCallouts.map((callout) => (
            <g
              key={callout.id}
              className="syn-star-svg-sat-label"
              data-slot="constellation-svg-sat-label"
              data-sat-id={callout.id}
              data-tone={
                callout.isFailed
                  ? "failed"
                  : callout.isAttention
                    ? "attention"
                    : callout.isInteractive
                      ? "interactive"
                      : "default"
              }
              data-dimmed={callout.dimmed ? "true" : undefined}
            >
              <rect
                x={callout.rect.x}
                y={callout.rect.y}
                width={callout.rect.w}
                height={callout.rect.h}
                rx={4}
                className="syn-star-svg-sat-label-pill"
              />
              <text
                x={callout.rect.x + callout.padX}
                y={callout.rect.y + callout.rect.h / 2 + 3.5}
                className="syn-star-svg-sat-label-text"
                data-moon={callout.isMoon ? "true" : undefined}
              >
                {callout.text}
              </text>
            </g>
          ))}
          {svgUrgentBadges.map((badge) => (
            <g
              key={badge.id}
              className="syn-star-svg-sat-label"
              data-slot="constellation-svg-urgent-overflow"
              data-thread-id={badge.threadId}
              data-hidden-urgent-count={badge.count}
              data-tone={badge.hasFailed ? "failed" : "attention"}
              data-dimmed={badge.dimmed ? "true" : undefined}
            >
              <rect
                x={badge.rect.x}
                y={badge.rect.y}
                width={badge.rect.w}
                height={badge.rect.h}
                rx={4}
                className="syn-star-svg-sat-label-pill"
              />
              <text
                x={badge.rect.x + badge.padX}
                y={badge.rect.y + badge.rect.h / 2 + 3.5}
                className="syn-star-svg-sat-label-text"
                data-moon="true"
              >
                {badge.text}
              </text>
            </g>
          ))}
          {svgSelectedAnchor !== null && svgSelectedScreen !== null ? (
            <g className="syn-star-svg-target" data-slot="constellation-svg-target">
              <path
                d={svgBracketPath(svgSelectedScreen, svgSelectedAnchor.half)}
                className="syn-star-svg-bracket"
                data-slot="constellation-svg-bracket"
              />
              <path
                d={svgTargetCrosshairPath(svgSelectedScreen, svgSelectedAnchor.half)}
                className="syn-star-svg-target-crosshair"
                data-slot="constellation-svg-target-crosshair"
              />
            </g>
          ) : null}
          {svgTetherRoute !== null ? (
            <g
              className="syn-star-svg-tether-group"
              data-slot="constellation-svg-tether"
              data-anchor-edge={svgTetherRoute.anchorEdge}
            >
              <path d={svgTetherRoute.svgPath} className="syn-star-svg-tether-halo" />
              <path d={svgTetherRoute.svgPath} className="syn-star-svg-tether" />
              <circle
                cx={svgTetherRoute.port.x}
                cy={svgTetherRoute.port.y}
                r={3.2}
                className="syn-star-svg-tether-port"
              />
            </g>
          ) : null}
        </svg>
      )}

      {/* Semantic keyboard & assistive layer (pointer clicks/hovers route through nearest-mark hit testing). */}
      <div
        className="syn-star-a11y-layer"
        role="region"
        aria-label={t(
          "Constellation star map. Arrow keys move between orchestrators and orbiting subagents.",
        )}
        data-pointer-mode={material ? "canvas" : "svg"}
      >
        {order.map((item) => {
          const isSelected = selectedId === item.id;
          let worldPt: StarPoint = { x: stageWidth / 2, y: stageHeight / 2 };
          const sys = scene.systems.find((entry) => entry.threadId === item.threadId);
          const placedPill =
            item.kind === "path" ? svgCollisionPillLayout?.pillById.get(item.id) : undefined;
          if (item.kind === "thread" && sys !== undefined) {
            worldPt = sys.center;
          } else if (item.kind === "seat") {
            worldPt = frameForSvg.satelliteById.get(item.id)?.point ?? worldPt;
          } else if (item.kind === "path") {
            worldPt =
              frameForSvg.collisionById.get(item.id)?.mid ??
              sys?.overflowCollision?.point ??
              worldPt;
          } else if (item.kind === "overflow-collisions" && sys?.overflowCollision != null) {
            worldPt = sys.overflowCollision.point;
          } else if (item.kind === "seats" && sys?.overflow != null) {
            worldPt = sys.overflow.point;
          }
          const screenPt = worldToScreen(worldPt, camera);
          const hitStyle: CSSProperties =
            placedPill !== undefined
              ? {
                  left: `${placedPill.rect.x}px`,
                  top: `${placedPill.rect.y}px`,
                  width: `${placedPill.rect.w}px`,
                  height: `${placedPill.rect.h}px`,
                }
              : { left: `${screenPt.x}px`, top: `${screenPt.y}px` };
          return (
            <button
              key={item.id}
              ref={registerItem(item.id)}
              type="button"
              tabIndex={rovingId === item.id ? 0 : -1}
              className="syn-star-hit"
              data-star-id={item.id}
              data-star-kind={item.kind}
              data-hit-box={placedPill !== undefined ? "rect" : undefined}
              aria-pressed={isSelected}
              aria-label={item.label}
              style={hitStyle}
              onClick={(event) => {
                if (event.clientX !== 0 || event.clientY !== 0) {
                  const pt = toStagePoint(event.clientX, event.clientY);
                  const hit = pt !== null ? hitTestStagePoint(pt) : null;
                  if (hit !== null) {
                    activateHit(hit);
                    return;
                  }
                }
                onSelect(item.selection);
              }}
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
              ref={registerPlate(sys.id)}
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
      {tooltip !== null && tooltipCopy !== null ? (
        <div
          className="syn-star-tooltip"
          data-slot="constellation-tooltip"
          data-tone={tooltipCopy.tone}
          role="tooltip"
          style={{
            left: `${Math.min(stageWidth - 236, Math.max(12, tooltip.x + 18))}px`,
            top: `${Math.min(stageHeight - 86, Math.max(12, tooltip.y - 26))}px`,
          }}
        >
          <div className="syn-star-tooltip-kicker">{tooltipCopy.kicker}</div>
          <div className="syn-star-tooltip-title">{tooltipCopy.title}</div>
          <div className="syn-star-tooltip-meta">{tooltipCopy.meta}</div>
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

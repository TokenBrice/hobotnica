import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";

import "../../../styles/synaptic-orbit.css";
import { useT } from "../../../i18n/index.ts";
import type { ConstellationCluster } from "../../../state/constellationSelectors.ts";
import { useCockpitStore } from "../../../state/cockpitStore.ts";
import { OrbitCrestGlyph } from "./OrbitCrestGlyph.tsx";
import {
  DEFAULT_ORBIT_TOKENS,
  ORBIT_CREST_LAYERS,
  createOrbitPalette,
  orbitCrestFrame,
  paintOrbitCrestLayer,
  paintOrbitLive,
  paintOrbitFleet,
  paintOrbitShell,
  parseCssColor,
  resolveBackingScale,
  type OrbitCrestImage,
  type OrbitCrestLayer,
  type OrbitPaintOptions,
  type OrbitPalette,
  type OrbitPaletteTokens,
  type OrbitRgb,
} from "./orbitPainter.ts";
import {
  ORBIT_CX,
  ORBIT_CY,
  ORBIT_H,
  ORBIT_LIFT,
  ORBIT_RADIUS,
  ORBIT_TILT,
  ORBIT_W,
  buildOrbitScene,
  curvePath,
  orbitPaintKey,
  planeOffset,
  polylinePath,
  resolveSceneMarkId,
  seatBudgetForPlotWidth,
  seatStateLabel,
  threadStatusLabel,
  traceIds,
  type OrbitFocusItem,
  type OrbitPoint,
  type OrbitScene,
  type OrbitSelection,
  type OrbitSeverity,
} from "./orbitScene.ts";

interface ElementSize {
  readonly width: number;
  readonly height: number;
}

const ZERO_SIZE: ElementSize = { width: 0, height: 0 };

/**
 * Content-box size, read in the mount or Activity reveal commit and then from a ResizeObserver.
 * A 0x0 read is `display: none` (a hidden lens), so the last real size is kept for the reveal.
 * The ref holds the latest read; while it differs from the state, a re-render is queued.
 */
function useElementSize(
  ref: RefObject<HTMLElement | null>,
): readonly [ElementSize, RefObject<ElementSize>] {
  const [size, setSize] = useState<ElementSize>(ZERO_SIZE);
  const latest = useRef<ElementSize>(ZERO_SIZE);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors the stage box from layout and its ResizeObserver
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = Math.round(el.clientWidth);
      const height = Math.round(el.clientHeight);
      if (width === 0 || height === 0) return;
      latest.current = { width, height };
      setSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return [size, latest];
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

/** Bumped when a stylesheet lands or loads, since a lazy theme applies after `data-theme` flips. */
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
  // `load` does not bubble from <link>, so listen in the capture phase.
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

function resolveToken(el: HTMLElement, name: string, fallback: OrbitRgb): OrbitRgb {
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

function readOrbitTokens(el: HTMLElement): OrbitPaletteTokens {
  return {
    cyan: resolveToken(el, "--syn-cyan", DEFAULT_ORBIT_TOKENS.cyan),
    brand: resolveToken(el, "--accent-brand", DEFAULT_ORBIT_TOKENS.brand),
    amber: resolveToken(el, "--status-needs-you", DEFAULT_ORBIT_TOKENS.amber),
    rose: resolveToken(el, "--status-failed", DEFAULT_ORBIT_TOKENS.rose),
    mint: resolveToken(el, "--status-success", DEFAULT_ORBIT_TOKENS.mint),
  };
}

interface PaintedScene {
  readonly key: string;
  readonly scene: OrbitScene;
  readonly selectedId: string | null;
  readonly trace: ReadonlySet<string>;
}

interface OrbitPaintRequest {
  readonly plot: HTMLElement;
  readonly shell: HTMLCanvasElement;
  readonly live: HTMLCanvasElement;
  readonly plotWidth: number;
  readonly plotHeight: number;
  readonly rich: boolean;
  readonly themeKey: string;
  readonly painted: PaintedScene;
}

/** What each surface last showed, keyed by the element so a remounted canvas always repaints. */
interface OrbitPaintCache {
  tokens: {
    readonly themeKey: string;
    readonly plot: HTMLElement;
    readonly key: string;
    readonly palette: OrbitPalette;
  } | null;
  shell: { readonly canvas: HTMLCanvasElement; readonly key: string } | null;
  fleet: { readonly canvas: HTMLCanvasElement; readonly key: string } | null;
  live: { readonly canvas: HTMLCanvasElement; readonly key: string } | null;
  crest: { readonly key: string; readonly image: OrbitCrestImage | undefined } | null;
  readonly crestSurfaces: Map<OrbitCrestLayer, HTMLCanvasElement>;
}

function createPaintCache(): OrbitPaintCache {
  return {
    tokens: null,
    shell: null,
    fleet: null,
    live: null,
    crest: null,
    crestSurfaces: new Map(),
  };
}

function fitCanvas(canvas: HTMLCanvasElement, width: number, height: number): boolean {
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

/** Undefined when an offscreen context is unavailable, so the live pass paints the crest inline. */
function crestImage(
  cache: OrbitPaintCache,
  options: OrbitPaintOptions,
  tokenKey: string,
  severity: OrbitSeverity,
): OrbitCrestImage | undefined {
  const key = `${options.pixelScale}:${options.rich}:${severity}:${tokenKey}`;
  if (cache.crest?.key === key) return cache.crest.image;
  const frame = orbitCrestFrame(options.pixelScale);
  const layers: Array<OrbitCrestImage["layers"][number]> = [];
  for (const { layer, composite } of ORBIT_CREST_LAYERS) {
    const surface = cache.crestSurfaces.get(layer) ?? document.createElement("canvas");
    cache.crestSurfaces.set(layer, surface);
    fitCanvas(surface, frame.width, frame.height);
    const ctx = surface.getContext("2d");
    if (ctx === null) {
      cache.crest = { key, image: undefined };
      return undefined;
    }
    paintOrbitCrestLayer(ctx, layer, severity, options);
    layers.push({ image: surface, composite });
  }
  const image = { frame, layers };
  cache.crest = { key, image };
  return image;
}

/** Repaints only the surfaces whose inputs changed; false when a 2D context is unavailable. */
function paintOrbitFrame(cache: OrbitPaintCache, request: OrbitPaintRequest): boolean {
  const { plot, shell, live, plotWidth, plotHeight, rich, themeKey, painted } = request;
  const shellCtx = shell.getContext("2d");
  const liveCtx = live.getContext("2d");
  if (shellCtx === null || liveCtx === null) return false;
  const ratio = resolveBackingScale(plotWidth, plotHeight, globalThis.devicePixelRatio ?? 1);
  const width = Math.round(plotWidth * ratio);
  const height = Math.round(plotHeight * ratio);
  const pixelScale = (plotWidth * ratio) / ORBIT_W;
  if (cache.tokens === null || cache.tokens.themeKey !== themeKey || cache.tokens.plot !== plot) {
    const tokens = readOrbitTokens(plot);
    const key = JSON.stringify(tokens);
    const palette = cache.tokens?.key === key ? cache.tokens.palette : createOrbitPalette(tokens);
    cache.tokens = { themeKey, plot, key, palette };
  }
  const tokenKey = cache.tokens.key;
  const options: OrbitPaintOptions = { palette: cache.tokens.palette, pixelScale, rich };
  const surfaceKey = `${width}x${height}:${rich}:${tokenKey}`;
  const shellResized = fitCanvas(shell, width, height);
  if (shellResized || cache.shell?.canvas !== shell || cache.shell.key !== surfaceKey) {
    paintOrbitShell(shellCtx, options);
    cache.shell = { canvas: shell, key: surfaceKey };
  }
  const liveKey = `${surfaceKey}:${painted.key}`;
  const liveResized = fitCanvas(live, width, height);
  if (liveResized || cache.live?.canvas !== live || cache.live.key !== liveKey) {
    // Reuse a single unselected projection. Geometry, status or palette changes invalidate it.
    const fleetKey = surfaceKey + orbitPaintKey(painted.scene, null, new Set());
    const fleet = cache.fleet?.canvas ?? document.createElement("canvas");
    const fleetCtx = fleet.getContext("2d");
    if (fleetCtx && (fitCanvas(fleet, width, height) || cache.fleet?.key !== fleetKey)) {
      paintOrbitFleet(fleetCtx, painted.scene, options);
      cache.fleet = { canvas: fleet, key: fleetKey };
    }
    paintOrbitLive(liveCtx, painted.scene, {
      ...options,
      fleet: fleetCtx ? fleet : undefined,
      selectedId: painted.selectedId,
      trace: painted.trace,
      crest: crestImage(cache, options, tokenKey, painted.scene.severity),
    });
    cache.live = { canvas: live, key: liveKey };
  }
  return true;
}

const pct = (point: OrbitPoint): CSSProperties => ({
  left: `${(point.x / ORBIT_W) * 100}%`,
  top: `${(point.y / ORBIT_H) * 100}%`,
});

const SEVERITY_WORD: Readonly<Record<OrbitSeverity, string>> = {
  failed: "failure",
  attention: "needs you",
  active: "live",
  quiet: "quiet",
};

function hexagonPoints(center: OrbitPoint, radius: number, sides: number): string {
  return Array.from({ length: sides }, (_, index) => {
    const angle = (index * Math.PI * 2) / sides;
    return `${(center.x + radius * Math.sin(angle)).toFixed(2)},${(center.y - radius * Math.cos(angle)).toFixed(2)}`;
  }).join(" ");
}

function bracketPath(center: OrbitPoint, half: number): string {
  const arm = half * 0.45;
  const { x, y } = center;
  return [
    `M ${x - half} ${y - half + arm} V ${y - half} H ${x - half + arm}`,
    `M ${x + half - arm} ${y - half} H ${x + half} V ${y - half + arm}`,
    `M ${x + half} ${y + half - arm} V ${y + half} H ${x + half - arm}`,
    `M ${x - half + arm} ${y + half} H ${x - half} V ${y + half - arm}`,
  ].join(" ");
}

function ringPath(radius: number, offset: number): string {
  const ry = radius * ORBIT_TILT;
  const cy = ORBIT_CY + offset;
  return `M ${ORBIT_CX - radius} ${cy} A ${radius} ${ry} 0 1 0 ${ORBIT_CX + radius} ${cy} A ${radius} ${ry} 0 1 0 ${ORBIT_CX - radius} ${cy}`;
}

interface TraceSegment {
  readonly key: string;
  readonly d: string;
  readonly kind: "link" | "fiber" | "leader" | "beam";
}

function traceSegments(scene: OrbitScene, id: string | null): ReadonlyArray<TraceSegment> {
  if (id === null) return [];
  const trace = traceIds(scene, id);
  const segments: TraceSegment[] = scene.links
    .filter((link) => trace.has(link.from) && trace.has(link.to))
    .map((link) => ({ key: link.id, d: link.d, kind: "link" }));
  const seat = scene.seats.find((mark) => mark.id === id);
  if (seat !== undefined) {
    segments.push({ key: `fiber:${seat.id}`, d: curvePath(seat.fiber), kind: "fiber" });
    segments.push({
      key: `beam:${seat.id}`,
      d: polylinePath([seat.point, seat.ground]),
      kind: "beam",
    });
  }
  for (const project of scene.projects) {
    if (trace.has(project.id) && project.label.shown && project.label.leader.length > 0) {
      segments.push({
        key: `leader:${project.id}`,
        d: polylinePath(project.label.leader),
        kind: "leader",
      });
    }
  }
  return segments;
}

function markCenter(
  scene: OrbitScene,
  id: string | null,
): { point: OrbitPoint; half: number } | null {
  if (id === null) return null;
  const seat = scene.seats.find((mark) => mark.id === id);
  if (seat !== undefined) return { point: seat.point, half: 15 };
  const thread = scene.threads.find((mark) => mark.id === id || mark.hiddenSeats?.id === id);
  if (thread !== undefined)
    return {
      point: thread.hiddenSeats?.id === id ? thread.hiddenSeats.point : thread.point,
      half: 17,
    };
  const aggregate = scene.threadAggregates.find((mark) => mark.id === id);
  if (aggregate !== undefined) return { point: aggregate.point, half: 15 };
  const path = scene.paths.find((mark) => mark.id === id);
  if (path !== undefined) return { point: path.point, half: 12 };
  const project = scene.projects.find((mark) => mark.id === id);
  if (project !== undefined) return { point: project.point, half: 21 };
  return null;
}

function nextFocusId(order: ReadonlyArray<OrbitFocusItem>, currentId: string, key: string) {
  const current = order.find((item) => item.id === currentId) ?? order[0];
  if (current === undefined) return null;
  const level = order.filter((item) => item.level === current.level);
  const index = level.findIndex((item) => item.id === current.id);
  switch (key) {
    case "ArrowRight":
      return level[(index + 1) % level.length]?.id ?? null;
    case "ArrowLeft":
      return level[(index - 1 + level.length) % level.length]?.id ?? null;
    case "Home":
      return level[0]?.id ?? null;
    case "End":
      return level.at(-1)?.id ?? null;
    case "ArrowUp":
      return current.parentId;
    case "ArrowDown":
      return order.find((item) => item.parentId === current.id)?.id ?? null;
    default:
      return null;
  }
}

export interface OrbitalInstrumentProps {
  readonly clusters: ReadonlyArray<ConstellationCluster>;
  readonly selection: OrbitSelection | null;
  readonly onSelect: (selection: OrbitSelection | null) => void;
  /** Scope line above the title, such as "All projects / Live". */
  readonly heading: string;
  readonly title: string;
  /** Deduplicated count of requests waiting on the operator in this scope. */
  readonly attentionCount?: number;
}

export function OrbitalInstrument({
  clusters,
  selection,
  onSelect,
  heading,
  title,
  attentionCount: suppliedAttentionCount,
}: OrbitalInstrumentProps) {
  const t = useT("constellation");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef<HTMLCanvasElement | null>(null);
  const transferRef = useRef<SVGPathElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const paintCacheRef = useRef<OrbitPaintCache | null>(null);
  const paintRequestRef = useRef<OrbitPaintRequest | null>(null);
  const frameRef = useRef<number | null>(null);
  const [stage, measuredStageRef] = useElementSize(stageRef);
  const intensity = useCockpitStore((state) => state.hudIntensity);
  const forcedColors = useMediaQuery("(forced-colors: active)");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const visible = useSyncExternalStore(
    subscribeVisibility,
    () => globalThis.document?.visibilityState !== "hidden",
    () => true,
  );
  const themeKey = useSyncExternalStore(subscribeRootTheme, rootThemeKey, () => "");
  const [contextLost, setContextLost] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);

  const measured = stage.width > 0 && stage.height > 0;
  const scale = measured ? Math.min(stage.width / ORBIT_W, stage.height / ORBIT_H) : 1;
  const plotWidth = Math.round(ORBIT_W * scale);
  const plotHeight = Math.round(ORBIT_H * scale);
  const material = canvasAvailable() && !forcedColors && intensity !== "stealth" && !contextLost;
  const rich = intensity === "overdrive";

  const scene = useMemo(
    () =>
      buildOrbitScene(clusters, {
        seatBudget: seatBudgetForPlotWidth(plotWidth),
        scale,
        selection,
      }),
    [clusters, plotWidth, scale, selection],
  );
  const selectedId = resolveSceneMarkId(scene, selection);
  const trace = useMemo(() => traceIds(scene, selectedId), [scene, selectedId]);
  const selectedSegments = useMemo(() => traceSegments(scene, selectedId), [scene, selectedId]);
  const previewSegments = useMemo(
    () => (previewId === null || previewId === selectedId ? [] : traceSegments(scene, previewId)),
    [previewId, scene, selectedId],
  );
  const transferSegment =
    selectedSegments.find((segment) => segment.kind === "fiber") ??
    selectedSegments.find((segment) => segment.kind === "link") ??
    null;
  // Telemetry ticks rebuild the scene; the canvas only repaints when a painted mark changes.
  const paintKey = orbitPaintKey(scene, selectedId, trace);
  const [painted, setPainted] = useState<PaintedScene>({ key: paintKey, scene, selectedId, trace });
  if (painted.key !== paintKey) setPainted({ key: paintKey, scene, selectedId, trace });
  const bracket = markCenter(scene, selectedId);
  const order = scene.focusOrder;
  const rovingId =
    (focusId !== null && order.some((item) => item.id === focusId) ? focusId : null) ??
    (selectedId !== null && order.some((item) => item.id === selectedId) ? selectedId : null) ??
    order[0]?.id ??
    null;

  // Runs on mount and on every Activity reveal. While hidden, WebKitGTK may purge the canvas
  // backing stores without a context event, so hiding forgets what the surfaces showed.
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- releases the pending canvas frame and paint cache on hide and unmount
  useLayoutEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      paintRequestRef.current = null;
      paintCacheRef.current = null;
    },
    [],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- paints canvases nothing has drawn yet in this commit, then folds later inputs into one pending frame
  useLayoutEffect(() => {
    const shell = shellRef.current;
    const live = liveRef.current;
    const plot = plotRef.current;
    if (!material || !measured || !visible || shell === null || live === null || plot === null) {
      paintRequestRef.current = null;
      // The SVG tier unmounts the canvases, and a hidden document may lose their backing stores.
      if (!material || !visible) paintCacheRef.current = null;
      return;
    }
    paintRequestRef.current = {
      plot,
      shell,
      live,
      plotWidth,
      plotHeight,
      rich,
      themeKey,
      painted,
    };
    const flush = () => {
      frameRef.current = null;
      const request = paintRequestRef.current;
      if (request === null) return;
      paintCacheRef.current ??= createPaintCache();
      if (!paintOrbitFrame(paintCacheRef.current, request)) setContextLost(true);
    };
    const cache = paintCacheRef.current;
    if (cache === null || cache.shell?.canvas !== shell || cache.live?.canvas !== live) {
      // Blank surfaces never reach the screen: mount, reveal and remount paint before this commit
      // shows. A size read in this commit re-renders synchronously, so that pass paints instead.
      const next = measuredStageRef.current;
      if (next.width !== stage.width || next.height !== stage.height) return;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      flush();
      return;
    }
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(flush);
  }, [
    material,
    measured,
    visible,
    plotWidth,
    plotHeight,
    rich,
    painted,
    themeKey,
    stage,
    measuredStageRef,
  ]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops to the SVG tier when WebKit discards the canvas context
  useEffect(() => {
    if (!material) return;
    const canvases = [shellRef.current, liveRef.current].filter(
      (canvas): canvas is HTMLCanvasElement => canvas !== null,
    );
    const onLost = () => setContextLost(true);
    for (const canvas of canvases) canvas.addEventListener("contextlost", onLost);
    return () => {
      for (const canvas of canvases) canvas.removeEventListener("contextlost", onLost);
    };
  }, [material]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- one bounded light transfer per selection change, cancelled when the selection moves again
  useEffect(() => {
    const path = transferRef.current;
    if (path === null || selectedId === null || reducedMotion || typeof path.animate !== "function")
      return;
    const length = typeof path.getTotalLength === "function" ? path.getTotalLength() : 0;
    if (!(length > 0)) return;
    const animation = path.animate(
      [
        { strokeDasharray: `${length}`, strokeDashoffset: `${length}`, opacity: 1 },
        { strokeDasharray: `${length}`, strokeDashoffset: "0", opacity: 0.2 },
      ],
      { duration: 220, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)", fill: "forwards" },
    );
    return () => animation.cancel();
  }, [selectedId, reducedMotion]);

  const registerItem = (id: string) => (element: HTMLButtonElement | null) => {
    if (element === null) itemRefs.current.delete(id);
    else itemRefs.current.set(id, element);
  };

  const onMapKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (rovingId === null) return;
    const next = nextFocusId(order, rovingId, event.key);
    if (next === null) return;
    event.preventDefault();
    setFocusId(next);
    itemRefs.current.get(next)?.focus();
  };

  const itemProps = (id: string, onActivate: () => void) => ({
    ref: registerItem(id),
    type: "button" as const,
    tabIndex: rovingId === id ? 0 : -1,
    "data-orbit-id": id,
    "aria-pressed": selectedId === id,
    "data-traced": trace.has(id) ? "true" : "false",
    onClick: onActivate,
    onFocus: () => {
      setFocusId(id);
      setPreviewId(id);
    },
    onBlur: () => setPreviewId((current) => (current === id ? null : current)),
    onPointerEnter: () => setPreviewId(id),
    onPointerLeave: () => setPreviewId((current) => (current === id ? null : current)),
  });

  const threadTitle = (threadId: string) =>
    clusters.flatMap((cluster) => cluster.threads).find((node) => node.thread.id === threadId)
      ?.thread.title ?? t("thread");
  const crestCenter: OrbitPoint = { x: ORBIT_CX, y: ORBIT_CY - 8 - ORBIT_LIFT };
  // A waiting seat usually also flags its thread, so the fallback never adds the two.
  const attentionCount =
    suppliedAttentionCount ??
    Math.max(scene.totals.seatCounts.attention, scene.totals.needsYouThreads);
  const hiddenCount = scene.totals.seats - scene.totals.visibleSeats;
  const plotStyle: CSSProperties | undefined = measured
    ? { width: plotWidth, height: plotHeight }
    : undefined;

  return (
    <div className="syn-orbit-instrument" data-slot="constellation-radar">
      <div ref={stageRef} className="syn-orbit-stage">
        <div
          ref={plotRef}
          className="syn-orbit-plot"
          style={plotStyle}
          data-material={material ? "canvas" : "svg"}
          data-severity={scene.severity}
        >
          {material ? (
            <>
              <canvas ref={shellRef} className="syn-orbit-canvas" aria-hidden="true" />
              <canvas ref={liveRef} className="syn-orbit-canvas" aria-hidden="true" />
            </>
          ) : null}
          <svg
            className="syn-orbit-svg"
            viewBox={`0 0 ${ORBIT_W} ${ORBIT_H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            data-slot="constellation-radar-svg"
          >
            {material ? null : (
              <g className="syn-orbit-fallback">
                <path
                  className="syn-orbit-ring"
                  data-orbit-ring="project"
                  d={ringPath(ORBIT_RADIUS.project, planeOffset("project"))}
                />
                <path
                  className="syn-orbit-ring"
                  data-orbit-ring="thread"
                  d={ringPath(ORBIT_RADIUS.thread, 0)}
                />
                <path
                  className="syn-orbit-ring"
                  data-orbit-ring="seat"
                  d={ringPath(ORBIT_RADIUS.seat, planeOffset("seat"))}
                />
                {scene.links.map((link) => (
                  <path
                    key={link.id}
                    className="syn-orbit-link"
                    data-link-kind={link.kind}
                    data-link-from={link.from}
                    data-link-to={link.to}
                    d={link.d}
                  />
                ))}
                {scene.projects.map((project) =>
                  project.label.shown ? (
                    <path
                      key={`leader:${project.id}`}
                      className="syn-orbit-leader"
                      d={polylinePath(project.label.leader)}
                    />
                  ) : null,
                )}
                {scene.projects.map((project) => (
                  <polygon
                    key={project.id}
                    className="syn-orbit-shape"
                    data-severity={project.severity}
                    points={hexagonPoints(project.point, 15, 6)}
                  />
                ))}
                {scene.threads.map((thread) => (
                  <polygon
                    key={thread.id}
                    className="syn-orbit-shape"
                    data-severity={thread.severity}
                    points={hexagonPoints(thread.point, 12, 4)}
                  />
                ))}
                {scene.threadAggregates.map((aggregate) => (
                  <polygon
                    key={aggregate.id}
                    className="syn-orbit-shape"
                    data-aggregate="true"
                    data-severity={aggregate.severity}
                    points={hexagonPoints(aggregate.point, 10, 4)}
                  />
                ))}
                {scene.paths.map((path) => (
                  <polygon
                    key={path.id}
                    className="syn-orbit-shape"
                    data-severity="attention"
                    points={hexagonPoints(path.point, 7, 4)}
                  />
                ))}
                {scene.seats.map((seat) => (
                  <g key={seat.id} className="syn-orbit-seat-shape" data-state={seat.state}>
                    <circle cx={seat.point.x} cy={seat.point.y} r={6} />
                    {seat.state === "needs_you" || seat.state === "paused" ? (
                      <polygon
                        points={hexagonPoints(seat.point, 12, 3)}
                        className="syn-orbit-request"
                      />
                    ) : null}
                  </g>
                ))}
              </g>
            )}
            <g className="syn-orbit-trace" data-trace="preview">
              {previewSegments.map((segment) => (
                <path key={segment.key} d={segment.d} data-segment={segment.kind} />
              ))}
            </g>
            <g className="syn-orbit-trace" data-trace="selected">
              {selectedSegments.map((segment) => (
                <path key={segment.key} d={segment.d} data-segment={segment.kind} />
              ))}
              {transferSegment !== null ? (
                <path
                  key={`transfer:${selectedId ?? ""}`}
                  ref={transferRef}
                  className="syn-orbit-transfer"
                  d={transferSegment.d}
                  data-orbit-transfer=""
                />
              ) : null}
            </g>
            {/* Like the canvas crest, the glyph covers the inner reach of the traced fibers. */}
            {material ? null : <OrbitCrestGlyph severity={scene.severity} />}
            {bracket !== null ? (
              <path
                className="syn-orbit-bracket"
                data-orbit-bracket={selectedId ?? ""}
                d={bracketPath(bracket.point, bracket.half)}
              />
            ) : null}
            {scene.threads.map((thread) =>
              thread.hiddenSeats ? (
                <path
                  key={thread.hiddenSeats.id}
                  d={polylinePath([thread.point, thread.hiddenSeats.point])}
                  className="syn-orbit-badge-line"
                  data-severity={thread.hiddenSeats.severity}
                />
              ) : null,
            )}
          </svg>

          <div className="syn-orbit-title">
            <div className="syn-orbit-kicker">{heading}</div>
            <strong>{title}</strong>
          </div>
          <div className="syn-orbit-tally" data-slot="constellation-radar-tally">
            <span>
              <b>{String(scene.totals.projects).padStart(2, "0")}</b>{" "}
              {t(scene.totals.projects === 1 ? "project" : "projects", {
                count: scene.totals.projects,
              })}
            </span>
            <span>
              <b>{String(scene.totals.threads).padStart(2, "0")}</b>{" "}
              {t(scene.totals.threads === 1 ? "thread" : "threads", {
                count: scene.totals.threads,
              })}
            </span>
            <span>
              <b>{String(scene.totals.seats).padStart(2, "0")}</b>{" "}
              {t(scene.totals.seats === 1 ? "seat" : "seats", { count: scene.totals.seats })}
            </span>
          </div>

          <div
            className="syn-orbit-marks"
            role="group"
            aria-label={t(
              "Orbital map. Arrow keys move along a ring, Up and Down move between rings.",
            )}
            onKeyDown={onMapKeyDown}
          >
            {scene.projects.map((project) => {
              const words = [
                t(project.threadCount === 1 ? "{count} thread" : "{count} threads", {
                  count: project.threadCount,
                }),
                t(project.seatCount === 1 ? "{count} seat" : "{count} seats", {
                  count: project.seatCount,
                }),
                project.seatCounts.attention > 0
                  ? t("{count} needs you", { count: project.seatCounts.attention })
                  : null,
                project.seatCounts.failed > 0
                  ? t("{count} failed", { count: project.seatCounts.failed })
                  : null,
              ].filter((part): part is string => part !== null);
              const select = () => onSelect(project.selection);
              const label = `${project.title}, ${words.join(", ")}, ${t(SEVERITY_WORD[project.severity])}`;
              if (!project.label.shown) {
                return (
                  <button
                    key={project.id}
                    {...itemProps(project.id, select)}
                    className="syn-orbit-hit"
                    data-kind="project"
                    data-severity={project.severity}
                    style={pct(project.point)}
                    aria-label={label}
                    title={project.title}
                  />
                );
              }
              const totals = words.slice(0, 2).join(" · ");
              const compact =
                (project.label.maxWidthPx ?? plotWidth) <
                14 + totals.length * Math.max(5.5, Math.min(8, plotWidth * 0.007));
              // The beacon is a pointer alias of the label, which stays the one focus and AT target.
              return [
                <span
                  key={`beacon:${project.id}`}
                  className="syn-orbit-beacon"
                  data-orbit-beacon={project.id}
                  data-severity={project.severity}
                  data-traced={trace.has(project.id) ? "true" : "false"}
                  style={pct(project.point)}
                  aria-hidden="true"
                  title={project.title}
                  onClick={() => {
                    itemRefs.current.get(project.id)?.focus({ preventScroll: true });
                    select();
                  }}
                  onPointerEnter={() => setPreviewId(project.id)}
                  onPointerLeave={() =>
                    setPreviewId((current) => (current === project.id ? null : current))
                  }
                />,
                <button
                  key={project.id}
                  {...itemProps(project.id, select)}
                  className="syn-orbit-label"
                  title={label}
                  data-kind="project"
                  data-side={project.label.side}
                  data-severity={project.severity}
                  style={{
                    top: `${(project.label.y / ORBIT_H) * 100}%`,
                    maxWidth: project.label.maxWidthPx,
                  }}
                  aria-label={label}
                >
                  <span className="syn-orbit-label-name">{project.title}</span>
                  <small>
                    {project.severity === "attention" ? "△ " : null}
                    {project.severity === "failed" ? "✕ " : null}
                    {compact ? `◇ ${project.threadCount} · ● ${project.seatCount}` : totals}
                  </small>
                </button>,
              ];
            })}
            {scene.threads.map((thread) => {
              const hiddenSeats = thread.hiddenSeats;
              const hiddenSeatParts =
                hiddenSeats === null
                  ? null
                  : [
                      t(
                        hiddenSeats.taskIds.length === 1
                          ? "{count} more seat in {title}"
                          : "{count} more seats in {title}",
                        { count: hiddenSeats.taskIds.length, title: thread.node.thread.title },
                      ),
                      hiddenSeats.counts.attention > 0
                        ? t("{count} needs you", { count: hiddenSeats.counts.attention })
                        : null,
                      hiddenSeats.counts.failed > 0
                        ? t("{count} failed", { count: hiddenSeats.counts.failed })
                        : null,
                    ].filter((part): part is string => part !== null);
              return (
                <span key={thread.id} className="syn-orbit-thread-slot" style={pct(thread.point)}>
                  <button
                    {...itemProps(thread.id, () => onSelect(thread.selection))}
                    className="syn-orbit-hit"
                    data-kind="thread"
                    data-severity={thread.severity}
                    aria-label={`${thread.node.thread.title}, ${threadStatusLabel(thread.node, t)}, ${t(
                      thread.seatCount === 1 ? "{count} seat" : "{count} seats",
                      { count: thread.seatCount },
                    )}`}
                    title={thread.node.thread.title}
                  />
                  {hiddenSeats !== null && hiddenSeatParts !== null ? (
                    <button
                      {...itemProps(hiddenSeats.id, () => onSelect(hiddenSeats.selection))}
                      className="syn-orbit-badge"
                      style={{
                        left: (hiddenSeats.point.x - thread.point.x) * scale,
                        top: (hiddenSeats.point.y - thread.point.y) * scale,
                      }}
                      data-kind="seats"
                      data-severity={hiddenSeats.severity}
                      aria-label={hiddenSeatParts.join(", ")}
                    >
                      +{hiddenSeats.taskIds.length}
                    </button>
                  ) : null}
                </span>
              );
            })}
            {scene.threadAggregates.map((aggregate) => {
              const moreThreads = t(
                aggregate.threadIds.length === 1 ? "{count} more thread" : "{count} more threads",
                { count: aggregate.threadIds.length },
              );
              const aggregateSeats = t(
                aggregate.seatCount === 1 ? "{count} seat" : "{count} seats",
                { count: aggregate.seatCount },
              );
              const aggregateParts = [
                t("{threads} with {seats}", { threads: moreThreads, seats: aggregateSeats }),
                aggregate.counts.attention > 0
                  ? t("{count} needs you", { count: aggregate.counts.attention })
                  : null,
                aggregate.counts.failed > 0
                  ? t("{count} failed", { count: aggregate.counts.failed })
                  : null,
              ].filter((part): part is string => part !== null);
              return (
                <button
                  key={aggregate.id}
                  {...itemProps(aggregate.id, () => onSelect(aggregate.selection))}
                  className="syn-orbit-hit syn-orbit-aggregate"
                  data-kind="threads"
                  data-severity={aggregate.severity}
                  style={pct(aggregate.point)}
                  aria-label={aggregateParts.join(", ")}
                >
                  +{aggregate.threadIds.length}
                </button>
              );
            })}
            {scene.seats.map((seat) => {
              const stateLabel = seatStateLabel(seat.state, t);
              return (
                <button
                  key={seat.id}
                  {...itemProps(seat.id, () => onSelect(seat.selection))}
                  className="syn-orbit-hit"
                  data-kind="seat"
                  data-state={seat.state}
                  style={pct(seat.point)}
                  aria-label={t("{seat}, {state}, in {thread}", {
                    seat: seat.label,
                    state: stateLabel,
                    thread: threadTitle(seat.threadId),
                  })}
                  title={`${seat.label} · ${stateLabel}`}
                />
              );
            })}
            {scene.paths.map((path) => (
              <button
                key={path.id}
                {...itemProps(path.id, () => onSelect(path.selection))}
                className="syn-orbit-hit"
                data-kind="path"
                style={pct(path.point)}
                aria-label={t("Shared edit path {path}, {editors}", {
                  path: path.collision.path,
                  editors: t(
                    path.collision.taskIds.length === 1 ? "{count} editor" : "{count} editors",
                    { count: path.collision.taskIds.length },
                  ),
                })}
                title={t("Shared edit path · {path}", { path: path.collision.path })}
              />
            ))}
          </div>

          <button
            type="button"
            className="syn-orbit-crest"
            data-slot="constellation-crest"
            data-posture={scene.severity}
            style={pct(crestCenter)}
            onClick={() => onSelect(null)}
            aria-label={t("Fleet overview")}
            title={t("Fleet overview")}
          />

          <div className="syn-orbit-legend" data-slot="constellation-radar-legend">
            <span>
              <em data-glyph="seat">●</em> {t("Seat")} <em data-glyph="thread">◇</em> {t("Thread")}{" "}
              <em data-glyph="project">⬡</em> {t("Project")} <em data-glyph="path">┄</em>{" "}
              {t("Shared edit path")}
            </span>
            <span>
              {attentionCount > 0 ? (
                <em data-tone="attention">△ {t("{count} needs you", { count: attentionCount })}</em>
              ) : null}
              {scene.totals.seatCounts.failed > 0 ? (
                <em data-tone="failed">
                  ✕ {t("{count} failed", { count: scene.totals.seatCounts.failed })}
                </em>
              ) : null}
              {hiddenCount > 0 ? (
                <span data-orbit-overflow={hiddenCount}>
                  {t("{visible} of {total} seats drawn · {count} counted in +N marks", {
                    visible: scene.totals.visibleSeats,
                    total: scene.totals.seats,
                    count: hiddenCount,
                  })}
                </span>
              ) : null}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

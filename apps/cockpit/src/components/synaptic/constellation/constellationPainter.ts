import type { CanonicalProviderKey } from "../../../state/providerOptions.ts";
import {
  resolveMarkAnchor,
  type ConstellationScene,
  type LiveSatellitePosition,
  type NodeSeverity,
  type OrbitalFrame,
  type StarPoint,
} from "./constellationScene.ts";

/* Pure Canvas 2D renderer for the full-screen 2D Astronomical Star-Chart Constellation.
 * Layer 1 (backdrop) is cached until resize/camera/theme changes; Layer 2 (live) renders
 * stars, orbital tracks, tapered comet wakes, nested sub-moons, de-overlapped labels, and filaments. */

export interface StarRgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface StarPaletteTokens {
  readonly canvas: StarRgb;
  readonly panel: StarRgb;
  readonly inkPrimary: StarRgb;
  readonly inkMuted: StarRgb;
  readonly cyan: StarRgb;
  readonly brand: StarRgb;
  readonly amber: StarRgb;
  readonly rose: StarRgb;
  readonly mint: StarRgb;
  readonly providers: Readonly<Record<CanonicalProviderKey | "custom", StarRgb>>;
}

export interface StarPalette {
  readonly tokens: StarPaletteTokens;
  readonly rgba: (color: StarRgb, alpha?: number) => string;
  readonly severityColor: (severity: NodeSeverity) => StarRgb;
  readonly providerColor: (key: CanonicalProviderKey | "custom") => StarRgb;
}

export interface StarCamera {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

export interface StarPaintLabels {
  readonly sharedEdit: string;
  readonly needsYou: string;
  readonly paused: string;
  readonly failed: string;
}

export interface BackdropPaintOptions {
  readonly palette: StarPalette;
  readonly rich: boolean;
}

export interface LivePaintOptions {
  readonly palette: StarPalette;
  readonly rich: boolean;
  readonly camera: StarCamera;
  readonly selectedId: string | null;
  readonly selectedThreadId: string | null;
  readonly focusedId: string | null;
  readonly hoveredId: string | null;
  readonly hoveredThreadId: string | null;
  readonly paneSlots: Readonly<Record<string, 1 | 2 | 3>>;
  readonly inspectorPort: StarPoint | null;
  readonly labels: StarPaintLabels;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const TAU = Math.PI * 2;
const MAX_BACKING_PIXELS = 4_500_000;
const MONO_FONT = '"Hobotnica Mono", "JetBrains Mono", ui-monospace, monospace';
const SANS_FONT = '"Hobotnica Sans", "Inter", system-ui, sans-serif';

const hex = (value: string): StarRgb => ({
  r: Number.parseInt(value.slice(1, 3), 16),
  g: Number.parseInt(value.slice(3, 5), 16),
  b: Number.parseInt(value.slice(5, 7), 16),
});

export const DEFAULT_STAR_TOKENS: StarPaletteTokens = {
  canvas: hex("#060a14"),
  panel: hex("#0b1224"),
  inkPrimary: hex("#edf3ff"),
  inkMuted: hex("#8293ad"),
  cyan: hex("#2ef2ff"),
  brand: hex("#c45aff"),
  amber: hex("#ffc857"),
  rose: hex("#ff3b6b"),
  mint: hex("#28f5a3"),
  providers: {
    codex: hex("#e6ecf5"),
    claude: hex("#ff7854"),
    gemini: hex("#a86bff"),
    glm: hex("#38f2ff"),
    grok: hex("#2af5a8"),
    deepseek: hex("#5ca4ff"),
    custom: hex("#9fb0cc"),
  },
};

export function parseCssColor(raw: string): StarRgb | null {
  const value = raw.trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/u.exec(value);
  if (short !== null) {
    return {
      r: Number.parseInt(short[1]! + short[1]!, 16),
      g: Number.parseInt(short[2]! + short[2]!, 16),
      b: Number.parseInt(short[3]! + short[3]!, 16),
    };
  }
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/u.test(value)) return hex(value);
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/u.exec(value);
  if (fn !== null) {
    const clamp = (part: string) => Math.max(0, Math.min(255, Math.round(Number(part))));
    return { r: clamp(fn[1]!), g: clamp(fn[2]!), b: clamp(fn[3]!) };
  }
  return null;
}

export function createStarPalette(tokens: StarPaletteTokens = DEFAULT_STAR_TOKENS): StarPalette {
  const rgba = (color: StarRgb, alpha = 1) =>
    alpha >= 1
      ? `rgb(${color.r},${color.g},${color.b})`
      : `rgba(${color.r},${color.g},${color.b},${Math.max(0, Math.min(1, alpha))})`;
  return {
    tokens,
    rgba,
    severityColor: (severity) => {
      switch (severity) {
        case "failed":
          return tokens.rose;
        case "attention":
          return tokens.amber;
        case "active":
          return tokens.cyan;
        case "quiet":
          return tokens.inkMuted;
      }
    },
    providerColor: (key) => tokens.providers[key] ?? tokens.providers.custom,
  };
}

/** Caps backing-store DPR so high-DPI ultra-wide windows stay smooth on WebKitGTK. */
export function resolveBackingScale(width: number, height: number, dpr: number): number {
  const safeDpr = Math.max(1, Math.min(2.5, Number.isFinite(dpr) ? dpr : 1));
  const area = Math.max(1, width) * Math.max(1, height);
  const maxDpr = Math.sqrt(MAX_BACKING_PIXELS / area);
  return Math.max(1, Math.min(safeDpr, maxDpr));
}

export function worldToScreen(point: StarPoint, camera: StarCamera): StarPoint {
  return {
    x: point.x * camera.zoom + camera.panX,
    y: point.y * camera.zoom + camera.panY,
  };
}

export function screenToWorld(point: StarPoint, camera: StarCamera): StarPoint {
  const zoom = Math.max(0.2, camera.zoom);
  return {
    x: (point.x - camera.panX) / zoom,
    y: (point.y - camera.panY) / zoom,
  };
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function rectsOverlap(a: Rect, b: Rect, pad = 4): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function overlapArea(a: Rect, b: Rect, pad = 4): number {
  if (!rectsOverlap(a, b, pad)) return 0;
  const xOverlap = Math.min(a.x + a.w + pad, b.x + b.w + pad) - Math.max(a.x, b.x);
  const yOverlap = Math.min(a.y + a.h + pad, b.y + b.h + pad) - Math.max(a.y, b.y);
  return Math.max(0, xOverlap) * Math.max(0, yOverlap);
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const angle = (i * Math.PI) / 4 - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    const px = cx + Math.cos(angle) * r;
    const py = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function drawDiamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, radius: number): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx + radius, cy);
  ctx.lineTo(cx, cy + radius);
  ctx.lineTo(cx - radius, cy);
  ctx.closePath();
}

/** Layer 1: obsidian space, subtle nebula wisps, tactical astronomical grid, and pinpoint stars. */
export function paintStarfieldBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: StarCamera,
  options: BackdropPaintOptions,
): void {
  const { palette, rich } = options;
  const { tokens, rgba } = palette;

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  ctx.fillStyle = rgba(tokens.canvas, 1);
  ctx.fillRect(0, 0, width, height);

  const px = camera.panX * 0.22;
  const py = camera.panY * 0.22;
  const bloomScale = rich ? 1.35 : 1;
  const nebulae: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly r: number;
    readonly color: StarRgb;
    readonly alpha: number;
  }> = [
    {
      x: width * 0.34 + px,
      y: height * 0.46 + py,
      r: Math.max(width, height) * 0.38,
      color: tokens.brand,
      alpha: 0.065 * bloomScale,
    },
    {
      x: width * 0.72 + px,
      y: height * 0.32 + py,
      r: Math.max(width, height) * 0.34,
      color: tokens.cyan,
      alpha: 0.055 * bloomScale,
    },
    {
      x: width * 0.62 + px,
      y: height * 0.76 + py,
      r: Math.max(width, height) * 0.28,
      color: tokens.brand,
      alpha: 0.045 * bloomScale,
    },
  ];
  for (const nebula of nebulae) {
    const grad = ctx.createRadialGradient(nebula.x, nebula.y, 0, nebula.x, nebula.y, nebula.r);
    grad.addColorStop(0, rgba(nebula.color, nebula.alpha));
    grad.addColorStop(0.55, rgba(nebula.color, nebula.alpha * 0.28));
    grad.addColorStop(1, rgba(nebula.color, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  const step = Math.max(36, Math.round(72 * Math.max(0.65, Math.min(1.6, camera.zoom))));
  const offsetX = ((camera.panX % step) + step) % step;
  const offsetY = ((camera.panY % step) + step) % step;

  ctx.beginPath();
  for (let x = offsetX; x <= width; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, height);
  }
  for (let y = offsetY; y <= height; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(width, y + 0.5);
  }
  ctx.strokeStyle = rgba(tokens.inkMuted, 0.065);
  ctx.lineWidth = 1;
  ctx.stroke();

  const major = step * 2;
  const majorX = ((camera.panX % major) + major) % major;
  const majorY = ((camera.panY % major) + major) % major;
  ctx.beginPath();
  for (let x = majorX; x <= width; x += major) {
    for (let y = majorY; y <= height; y += major) {
      ctx.moveTo(x - 4, y + 0.5);
      ctx.lineTo(x + 5, y + 0.5);
      ctx.moveTo(x + 0.5, y - 4);
      ctx.lineTo(x + 0.5, y + 5);
    }
  }
  ctx.strokeStyle = rgba(tokens.cyan, 0.16);
  ctx.lineWidth = 1;
  ctx.stroke();

  let seed = 918273645;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const starCount = Math.min(140, Math.max(55, Math.round((width * height) / 11_000)));
  for (let i = 0; i < starCount; i += 1) {
    const sx = (((rand() * width + camera.panX * 0.15) % width) + width) % width;
    const sy = (((rand() * height + camera.panY * 0.15) % height) + height) % height;
    const r = 0.55 + rand() * 0.95;
    const tonePick = rand();
    const color =
      tonePick > 0.82 ? tokens.cyan : tonePick > 0.66 ? tokens.brand : tokens.inkPrimary;
    ctx.fillStyle = rgba(color, 0.14 + rand() * 0.36);
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, TAU);
    ctx.fill();
  }

  ctx.restore();
}

function paintTaperedWake(
  ctx: CanvasRenderingContext2D,
  center: StarPoint,
  radius: number,
  angleRad: number,
  wakeSpanRad: number,
  color: StarRgb,
  rgba: StarPalette["rgba"],
  isMoon: boolean,
  rich: boolean,
): void {
  if (wakeSpanRad <= 0.01) return;
  const segments = 14;
  const baseWidth = isMoon ? 2.6 : 4.2;
  const step = wakeSpanRad / segments;
  for (let i = 0; i < segments; i += 1) {
    const a0 = angleRad + i * step;
    const a1 = angleRad + (i + 1.15) * step;
    const t = 1 - i / segments;
    const falloff = t * t;
    ctx.beginPath();
    ctx.arc(center.x, center.y, radius, a0, a1);
    ctx.strokeStyle = rgba(color, (rich ? 0.85 : 0.72) * falloff);
    ctx.lineWidth = Math.max(0.7, baseWidth * falloff);
    ctx.lineCap = "round";
    ctx.stroke();
  }
}

function paintSatelliteBody(
  ctx: CanvasRenderingContext2D,
  live: LiveSatellitePosition,
  options: LivePaintOptions,
  systemAlpha: number,
): void {
  const { mark, center, angleRad, point } = live;
  const { palette, rich, selectedId, hoveredId } = options;
  const { tokens, rgba } = palette;
  const isMoon = mark.parentSeatId !== null;
  const isSelected = selectedId === mark.id;
  const isHovered = hoveredId === mark.id;
  const providerColor = palette.providerColor(mark.providerKey);

  ctx.save();
  ctx.globalAlpha = systemAlpha;

  if (isMoon) {
    ctx.beginPath();
    ctx.setLineDash([2.5, 4]);
    ctx.arc(center.x, center.y, mark.orbitRadius, 0, TAU);
    ctx.strokeStyle = rgba(providerColor, 0.36);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (mark.wakeSpanRad > 0) {
    paintTaperedWake(
      ctx,
      center,
      mark.orbitRadius,
      angleRad,
      mark.wakeSpanRad,
      providerColor,
      rgba,
      isMoon,
      rich,
    );
  }

  const orbR = isMoon ? 4.4 : 6.4;
  const isAttention = mark.state === "needs_you" || mark.state === "paused";
  const isFailed = mark.state === "failed";

  if (isAttention) {
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, 22);
    glow.addColorStop(0, rgba(tokens.amber, rich ? 0.55 : 0.42));
    glow.addColorStop(1, rgba(tokens.amber, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 22, 0, TAU);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR + 4.5);
    ctx.strokeStyle = rgba(tokens.amber, 0.85);
    ctx.lineWidth = 1.4;
    ctx.stroke();

    drawDiamond(ctx, point.x, point.y, orbR);
    ctx.fillStyle = rgba(tokens.amber, 0.96);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR * 0.45);
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
    ctx.fill();
  } else if (isFailed) {
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, 20);
    glow.addColorStop(0, rgba(tokens.rose, 0.45));
    glow.addColorStop(1, rgba(tokens.rose, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 20, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + 3, 0, TAU);
    ctx.strokeStyle = rgba(tokens.rose, 0.85);
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR, 0, TAU);
    ctx.fillStyle = rgba(tokens.rose, 0.95);
    ctx.fill();

    const xR = orbR * 0.48;
    ctx.beginPath();
    ctx.moveTo(point.x - xR, point.y - xR);
    ctx.lineTo(point.x + xR, point.y + xR);
    ctx.moveTo(point.x + xR, point.y - xR);
    ctx.lineTo(point.x - xR, point.y + xR);
    ctx.strokeStyle = rgba(tokens.canvas, 0.95);
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else {
    const activeOrb = mark.angularSpeedRadPerSec > 0;
    const haloR = isSelected || isHovered ? orbR + 12 : activeOrb ? orbR + 9 : orbR + 4;
    const glow = ctx.createRadialGradient(point.x, point.y, 1, point.x, point.y, haloR);
    glow.addColorStop(0, rgba(providerColor, activeOrb ? 0.52 : 0.24));
    glow.addColorStop(1, rgba(providerColor, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, haloR, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + 2, 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.9);
    ctx.fill();
    ctx.strokeStyle = rgba(providerColor, activeOrb || isSelected ? 0.9 : 0.45);
    ctx.lineWidth = isSelected || isHovered ? 1.8 : 1.2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR * 0.66, 0, TAU);
    ctx.fillStyle = rgba(providerColor, activeOrb ? 1 : 0.6);
    ctx.fill();

    if (activeOrb) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, orbR * 0.28, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
      ctx.fill();
    }
  }

  ctx.restore();
}

function drawTargetBrackets(
  ctx: CanvasRenderingContext2D,
  center: StarPoint,
  half: number,
  color: string,
  dashed = false,
): void {
  const arm = Math.max(6, half * 0.36);
  const { x, y } = center;
  ctx.save();
  if (dashed) ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x - half, y - half + arm);
  ctx.lineTo(x - half, y - half);
  ctx.lineTo(x - half + arm, y - half);

  ctx.moveTo(x + half - arm, y - half);
  ctx.lineTo(x + half, y - half);
  ctx.lineTo(x + half, y - half + arm);

  ctx.moveTo(x + half, y + half - arm);
  ctx.lineTo(x + half, y + half);
  ctx.lineTo(x + half - arm, y + half);

  ctx.moveTo(x - half + arm, y + half);
  ctx.lineTo(x - half, y + half);
  ctx.lineTo(x - half, y + half - arm);

  ctx.strokeStyle = color;
  ctx.lineWidth = dashed ? 1.4 : 1.6;
  ctx.stroke();
  ctx.restore();
}

function scoreLabelRect(
  rect: Rect,
  obstacles: ReadonlyArray<Rect>,
  placed: ReadonlyArray<Rect>,
  viewportW: number,
  viewportH: number,
): number {
  let penalty = 0;
  // Penalize viewport clipping strongly so labels stay readable near screen edges.
  if (rect.x < 8) penalty += (8 - rect.x) * 40;
  if (rect.y < 44) penalty += (44 - rect.y) * 40;
  if (rect.x + rect.w > viewportW - 8) penalty += (rect.x + rect.w - (viewportW - 8)) * 40;
  if (rect.y + rect.h > viewportH - 42) penalty += (rect.y + rect.h - (viewportH - 42)) * 40;
  for (const box of obstacles) penalty += overlapArea(rect, box, 4) * 3;
  for (const box of placed) penalty += overlapArea(rect, box, 3) * 2;
  return penalty;
}

/** Layer 2: constellation sightlines, orchestrator stars, orbiting satellites, de-overlapped labels, and filaments. */
export function paintConstellationLive(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scene: ConstellationScene,
  frame: OrbitalFrame,
  options: LivePaintOptions,
): void {
  const {
    palette,
    rich,
    camera,
    selectedId,
    selectedThreadId,
    focusedId,
    hoveredId,
    hoveredThreadId,
    paneSlots,
    inspectorPort,
    labels,
  } = options;
  const { tokens, rgba } = palette;

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // World-space geometry pass (sightlines, rings, cores, collision chords, satellites, +N chips).
  ctx.save();
  ctx.translate(camera.panX, camera.panY);
  ctx.scale(camera.zoom, camera.zoom);

  const systemByThread = new Map(scene.systems.map((sys) => [sys.threadId, sys]));
  for (const link of scene.repoLinks) {
    const fromSys = systemByThread.get(link.fromThreadId);
    const toSys = systemByThread.get(link.toThreadId);
    if (fromSys === undefined || toSys === undefined) continue;
    const dx = link.to.x - link.from.x;
    const dy = link.to.y - link.from.y;
    const dist = Math.hypot(dx, dy);
    const padA = fromSys.coreRadius + 8;
    const padB = toSys.coreRadius + 8;
    if (dist <= padA + padB) continue;
    const nx = dx / dist;
    const ny = dy / dist;
    const emphasized =
      selectedThreadId === link.fromThreadId ||
      selectedThreadId === link.toThreadId ||
      hoveredThreadId === link.fromThreadId ||
      hoveredThreadId === link.toThreadId;
    const alpha = selectedThreadId !== null && !emphasized ? 0.14 : emphasized ? 0.45 : 0.28;

    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([3, 6]);
    ctx.moveTo(link.from.x + nx * padA, link.from.y + ny * padA);
    ctx.lineTo(link.to.x - nx * padB, link.to.y - ny * padB);
    ctx.strokeStyle = rgba(tokens.cyan, alpha);
    ctx.lineWidth = emphasized ? 1.3 : 1;
    ctx.stroke();
    ctx.restore();
  }

  for (const liveSystem of frame.systems) {
    const sys = liveSystem.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const isCoreSelected = selectedId === sys.id;
    const isCoreHovered = hoveredId === sys.id;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    const sevColor = palette.severityColor(sys.severity);

    ctx.save();
    ctx.globalAlpha = dim;

    if (sys.shellRadii.length === 0) {
      ctx.beginPath();
      ctx.setLineDash([2.5, 4.5]);
      ctx.arc(sys.center.x, sys.center.y, sys.coronaRadius, 0, TAU);
      ctx.strokeStyle = rgba(sevColor, isSystemSelected || isSystemHovered ? 0.45 : 0.25);
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      for (let i = 0; i < 4; i += 1) {
        const a = (i * Math.PI) / 2;
        const r0 = sys.coronaRadius - 4;
        const r1 = sys.coronaRadius + 5;
        ctx.moveTo(sys.center.x + Math.cos(a) * r0, sys.center.y + Math.sin(a) * r0);
        ctx.lineTo(sys.center.x + Math.cos(a) * r1, sys.center.y + Math.sin(a) * r1);
      }
      ctx.strokeStyle = rgba(sevColor, 0.38);
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      for (let s = 0; s < sys.shellRadii.length; s += 1) {
        const r = sys.shellRadii[s]!;
        ctx.beginPath();
        ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
        ctx.strokeStyle = rgba(
          s === 0 ? tokens.cyan : tokens.brand,
          isSystemSelected ? 0.38 : isSystemHovered ? 0.32 : 0.22,
        );
        ctx.lineWidth = isSystemSelected ? 1.35 : 1.05;
        ctx.stroke();
      }

      if (isSystemSelected) {
        const outerR = sys.shellRadii.at(-1)! + 12;
        ctx.beginPath();
        for (let deg = 0; deg < 360; deg += 5) {
          const rad = (deg * Math.PI) / 180;
          const major = deg % 30 === 0;
          const len = major ? 7 : 3;
          ctx.moveTo(sys.center.x + Math.cos(rad) * outerR, sys.center.y + Math.sin(rad) * outerR);
          ctx.lineTo(
            sys.center.x + Math.cos(rad) * (outerR + len),
            sys.center.y + Math.sin(rad) * (outerR + len),
          );
        }
        ctx.strokeStyle = rgba(tokens.cyan, 0.36);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    const auraR = sys.coreRadius * (rich ? 2.4 : 2);
    const aura = ctx.createRadialGradient(
      sys.center.x,
      sys.center.y,
      2,
      sys.center.x,
      sys.center.y,
      auraR,
    );
    aura.addColorStop(0, rgba(sevColor, sys.severity === "quiet" ? 0.2 : 0.36));
    aura.addColorStop(0.5, rgba(tokens.brand, 0.14));
    aura.addColorStop(1, rgba(tokens.brand, 0));
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, auraR, 0, TAU);
    ctx.fill();

    const ringOuter = sys.coreRadius + 6;
    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, ringOuter, 0, TAU);
    ctx.strokeStyle = rgba(
      sys.severity === "failed" || sys.severity === "attention" ? sevColor : tokens.brand,
      isCoreSelected || isCoreHovered ? 0.9 : 0.6,
    );
    ctx.lineWidth = 1.25;
    ctx.stroke();

    ctx.beginPath();
    for (let i = 0; i < 24; i += 1) {
      const a = (i * TAU) / 24;
      const major = i % 6 === 0;
      const r0 = ringOuter + 1.5;
      const r1 = ringOuter + (major ? 5.5 : 3);
      ctx.moveTo(sys.center.x + Math.cos(a) * r0, sys.center.y + Math.sin(a) * r0);
      ctx.lineTo(sys.center.x + Math.cos(a) * r1, sys.center.y + Math.sin(a) * r1);
    }
    ctx.strokeStyle = rgba(tokens.brand, 0.45);
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius, 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.94);
    ctx.fill();
    ctx.strokeStyle = rgba(sevColor, isCoreSelected || isCoreHovered ? 1 : 0.85);
    ctx.lineWidth = isCoreSelected ? 2 : 1.5;
    ctx.stroke();

    drawFourPointStar(
      ctx,
      sys.center.x,
      sys.center.y,
      sys.coreRadius * 0.62,
      sys.coreRadius * 0.21,
    );
    ctx.fillStyle = rgba(sevColor, sys.severity === "quiet" ? 0.45 : 0.9);
    ctx.fill();
    ctx.strokeStyle = rgba(tokens.inkPrimary, 0.92);
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius * 0.14, 0, TAU);
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
    ctx.fill();

    // Multi-segment shared-edit amber arcs + clickable pill.
    for (const chord of liveSystem.collisions) {
      const chordSelected = selectedId === chord.mark.id;
      const chordHovered = hoveredId === chord.mark.id;
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      for (const seg of chord.segments) {
        ctx.moveTo(seg.from.x, seg.from.y);
        ctx.quadraticCurveTo(seg.control.x, seg.control.y, seg.to.x, seg.to.y);
      }
      ctx.strokeStyle = rgba(tokens.amber, chordSelected || chordHovered ? 0.96 : 0.72);
      ctx.lineWidth = chordSelected || chordHovered ? 2 : 1.4;
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.font = `500 9.5px ${MONO_FONT}`;
      const pillText = labels.sharedEdit;
      const textW = ctx.measureText(pillText).width;
      const pw = textW + 12;
      const ph = 16;
      drawRoundedRect(ctx, chord.mid.x - pw / 2, chord.mid.y - ph / 2, pw, ph, 4);
      ctx.fillStyle = rgba(tokens.panel, 0.95);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.amber, 0.78);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = rgba(tokens.amber, 0.98);
      ctx.textBaseline = "middle";
      ctx.fillText(pillText, chord.mid.x - textW / 2, chord.mid.y + 0.5);
      ctx.restore();
    }

    for (const liveSat of liveSystem.satellites) {
      paintSatelliteBody(ctx, liveSat, options, dim);
    }

    if (sys.overflow !== null) {
      const ov = sys.overflow;
      const ovSelected = selectedId === ov.id;
      const ovHovered = hoveredId === ov.id;
      const label = `+${ov.count}`;
      ctx.font = `600 10.5px ${MONO_FONT}`;
      const tw = ctx.measureText(label).width;
      const pw = tw + 12;
      const ph = 20;
      drawRoundedRect(ctx, ov.point.x - pw / 2, ov.point.y - ph / 2, pw, ph, 5);
      ctx.fillStyle = rgba(tokens.panel, 0.96);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.cyan, ovSelected || ovHovered ? 0.95 : 0.65);
      ctx.lineWidth = ovSelected || ovHovered ? 1.6 : 1.1;
      ctx.stroke();
      ctx.fillStyle = rgba(tokens.cyan, 0.98);
      ctx.textBaseline = "middle";
      ctx.fillText(label, ov.point.x - tw / 2, ov.point.y + 0.5);
    }

    ctx.restore();
  }

  ctx.restore(); // end world transform

  // 2. Screen-space label placement pass (avoids covering star cores, satellites, beacons, or edges).
  const obstacles: Rect[] = [];
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const coreScreen = worldToScreen(sys.center, camera);
    const coreR = (sys.coreRadius + 6) * camera.zoom;
    obstacles.push({
      x: coreScreen.x - coreR,
      y: coreScreen.y - coreR,
      w: coreR * 2,
      h: coreR * 2,
    });
    for (const sat of liveSys.satellites) {
      const satScreen = worldToScreen(sat.point, camera);
      const r = 13;
      obstacles.push({ x: satScreen.x - r, y: satScreen.y - r, w: r * 2, h: r * 2 });
    }
    if (sys.overflow !== null) {
      const ovScreen = worldToScreen(sys.overflow.point, camera);
      obstacles.push({ x: ovScreen.x - 20, y: ovScreen.y - 12, w: 40, h: 24 });
    }
  }

  const placedLabels: Rect[] = [];
  const showSatelliteLabels = camera.zoom >= 0.72 && scene.systems.length <= 6;

  // Place orchestrator title plates first (always clear of cores and satellites).
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    const centerScreen = worldToScreen(sys.center, camera);
    const paneNumber = paneSlots[sys.threadId];
    const titleText = truncateText(sys.title, camera.zoom < 0.7 ? 20 : 30);
    const repoText = `[${truncateText(sys.projectTitle, 22)}]`;

    ctx.font = `600 12px ${SANS_FONT}`;
    const titleW = ctx.measureText(titleText).width;
    ctx.font = `500 10px ${MONO_FONT}`;
    const repoW = ctx.measureText(repoText).width;
    const paneExtra = paneNumber !== undefined ? 26 : 0;
    const plateW = Math.max(titleW + paneExtra, repoW) + 20;
    const plateH = 36;
    const gap = Math.round((sys.coreRadius + 16) * camera.zoom);

    const candidates: ReadonlyArray<Rect> = [
      // Preferred side, opposite side, below core, above core, then outside outer orbit.
      sys.labelSide === "right"
        ? { x: centerScreen.x + gap, y: centerScreen.y - plateH / 2, w: plateW, h: plateH }
        : {
            x: centerScreen.x - gap - plateW,
            y: centerScreen.y - plateH / 2,
            w: plateW,
            h: plateH,
          },
      sys.labelSide === "right"
        ? { x: centerScreen.x - gap - plateW, y: centerScreen.y - plateH / 2, w: plateW, h: plateH }
        : { x: centerScreen.x + gap, y: centerScreen.y - plateH / 2, w: plateW, h: plateH },
      { x: centerScreen.x - plateW / 2, y: centerScreen.y + gap, w: plateW, h: plateH },
      { x: centerScreen.x - plateW / 2, y: centerScreen.y - gap - plateH, w: plateW, h: plateH },
      {
        x: centerScreen.x - plateW / 2,
        y: centerScreen.y + Math.round(sys.envelopeRadius * camera.zoom) + 6,
        w: plateW,
        h: plateH,
      },
    ];

    let bestRect = candidates[0]!;
    let bestPenalty = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const score = scoreLabelRect(candidate, obstacles, placedLabels, width, height);
      if (score < bestPenalty) {
        bestPenalty = score;
        bestRect = candidate;
        if (score === 0) break;
      }
    }
    placedLabels.push(bestRect);

    ctx.save();
    ctx.globalAlpha = dim;
    drawRoundedRect(ctx, bestRect.x, bestRect.y, bestRect.w, bestRect.h, 6);
    ctx.fillStyle = rgba(tokens.panel, isSystemSelected ? 0.94 : 0.86);
    ctx.fill();
    ctx.strokeStyle = isSystemSelected
      ? rgba(tokens.cyan, 0.72)
      : rgba(tokens.inkMuted, isSystemHovered ? 0.45 : 0.24);
    ctx.lineWidth = isSystemSelected ? 1.3 : 1;
    ctx.stroke();

    let textStartX = bestRect.x + 10;
    if (paneNumber !== undefined) {
      const paneLabel = String(paneNumber).padStart(2, "0");
      drawRoundedRect(ctx, textStartX, bestRect.y + 6, 20, 14, 3);
      ctx.fillStyle = rgba(tokens.cyan, 0.16);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.cyan, 0.55);
      ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.font = `600 9.5px ${MONO_FONT}`;
      ctx.fillStyle = rgba(tokens.cyan, 0.98);
      ctx.textBaseline = "middle";
      ctx.fillText(paneLabel, textStartX + 4, bestRect.y + 13.5);
      textStartX += 25;
    }

    ctx.font = `600 12px ${SANS_FONT}`;
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.96);
    ctx.textBaseline = "middle";
    ctx.fillText(titleText, textStartX, bestRect.y + 13);

    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = rgba(tokens.inkMuted, 0.92);
    ctx.fillText(repoText, bestRect.x + 10, bestRect.y + 27);
    ctx.restore();
  }

  // Place satellite callouts (eliding low-priority ones only if they would collide with a mark/plate).
  for (const liveSys of frame.systems) {
    const sys = liveSys.mark;
    const isSystemSelected = selectedThreadId === sys.threadId;
    const isSystemHovered = hoveredThreadId === sys.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    for (const liveSat of liveSys.satellites) {
      const { mark, angleRad, point } = liveSat;
      const isAttention = mark.state === "needs_you" || mark.state === "paused";
      const isFailed = mark.state === "failed";
      const isSelected = selectedId === mark.id;
      const isHovered = hoveredId === mark.id;
      const urgent = isAttention || isFailed || isSelected || isHovered;
      if (!urgent && !showSatelliteLabels && !isSystemSelected && !isSystemHovered) continue;

      const isMoon = mark.parentSeatId !== null;
      const badge = isAttention
        ? mark.state === "paused"
          ? labels.paused
          : labels.needsYou
        : isFailed
          ? labels.failed
          : null;
      const text =
        badge !== null
          ? `${mark.shortLabel} · ${badge}`
          : `${mark.providerLabel.toLowerCase()} · ${mark.shortLabel}`;
      ctx.font = `500 ${isMoon ? 9.5 : 10.5}px ${MONO_FONT}`;
      const textW = ctx.measureText(text).width;
      const padX = 6;
      const pillW = textW + padX * 2;
      const pillH = isMoon ? 16 : 18;
      const screenPt = worldToScreen(point, camera);
      const offset = (isMoon ? 9 : 13) * Math.max(0.75, Math.min(1.2, camera.zoom));
      const rightFirst = Math.cos(angleRad) >= -0.12;

      const candidates: ReadonlyArray<Rect> = rightFirst
        ? [
            { x: screenPt.x + offset, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - offset - pillW, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y - offset - pillH, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y + offset, w: pillW, h: pillH },
          ]
        : [
            { x: screenPt.x - offset - pillW, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x + offset, y: screenPt.y - pillH / 2, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y - offset - pillH, w: pillW, h: pillH },
            { x: screenPt.x - pillW / 2, y: screenPt.y + offset, w: pillW, h: pillH },
          ];

      let bestRect = candidates[0]!;
      let bestPenalty = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        const score = scoreLabelRect(candidate, obstacles, placedLabels, width, height);
        if (score < bestPenalty) {
          bestPenalty = score;
          bestRect = candidate;
          if (score === 0) break;
        }
      }
      // Elide non-urgent satellite labels that would crowd another mark or plate.
      if (!urgent && bestPenalty > 400) continue;
      placedLabels.push(bestRect);

      const providerColor = palette.providerColor(mark.providerKey);
      ctx.save();
      ctx.globalAlpha = dim;
      drawRoundedRect(ctx, bestRect.x, bestRect.y, bestRect.w, bestRect.h, 4);
      ctx.fillStyle = rgba(tokens.panel, isAttention || isFailed ? 0.94 : 0.84);
      ctx.fill();
      ctx.strokeStyle = isAttention
        ? rgba(tokens.amber, 0.72)
        : isFailed
          ? rgba(tokens.rose, 0.72)
          : rgba(providerColor, isSelected || isHovered ? 0.65 : 0.28);
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = isAttention
        ? rgba(tokens.amber, 0.98)
        : isFailed
          ? rgba(tokens.rose, 0.98)
          : rgba(tokens.inkPrimary, isSelected || isHovered ? 0.98 : 0.88);
      ctx.textBaseline = "middle";
      ctx.fillText(text, bestRect.x + padX, bestRect.y + bestRect.h / 2 + 0.5);
      ctx.restore();
    }
  }

  // 3. Screen-space focus brackets (live orbital coordinates, never stale DOM offsets).
  if (focusedId !== null && focusedId !== selectedId) {
    const focusAnchor = resolveMarkAnchor(scene, frame, focusedId, camera.zoom);
    if (focusAnchor !== null) {
      drawTargetBrackets(
        ctx,
        worldToScreen(focusAnchor.point, camera),
        focusAnchor.half + 3,
        rgba(tokens.inkPrimary, 0.85),
        true,
      );
    }
  }

  // 4. Selection target brackets + leader filament to floating HUD inspector.
  if (selectedId !== null) {
    const anchor = resolveMarkAnchor(scene, frame, selectedId, camera.zoom);
    if (anchor !== null) {
      const screenPos = worldToScreen(anchor.point, camera);
      drawTargetBrackets(ctx, screenPos, anchor.half, rgba(tokens.cyan, 0.95));

      if (inspectorPort !== null) {
        const startX =
          screenPos.x + (inspectorPort.x >= screenPos.x ? anchor.half + 4 : -(anchor.half + 4));
        const startY = screenPos.y;
        const elbowX =
          inspectorPort.x >= startX
            ? Math.max(startX + 18, inspectorPort.x - 36)
            : Math.min(startX - 18, inspectorPort.x + 36);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(startX, startY);
        ctx.lineTo(elbowX, inspectorPort.y);
        ctx.lineTo(inspectorPort.x, inspectorPort.y);
        ctx.strokeStyle = rgba(tokens.cyan, 0.25);
        ctx.lineWidth = 4;
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(startX, startY);
        ctx.lineTo(elbowX, inspectorPort.y);
        ctx.lineTo(inspectorPort.x, inspectorPort.y);
        ctx.strokeStyle = rgba(tokens.cyan, 0.88);
        ctx.lineWidth = 1.4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(inspectorPort.x, inspectorPort.y, 3.2, 0, TAU);
        ctx.fillStyle = rgba(tokens.cyan, 1);
        ctx.fill();
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

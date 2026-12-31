import {
  COLLISION_KICKER_FONT,
  COLLISION_PATH_FONT,
  TETHER_CORNER_RADIUS,
  arcPoint,
  chamferedRectPoints,
  commandBezel,
  commandSightlines,
  commandVector,
  computeCollisionPillLayout,
  computeInspectorTetherRoute,
  computeRepoSightlineArc,
  computeSatelliteCalloutLayout,
  visibleSegment,
  visibleSightline,
  worldToScreen,
  type CollisionPillLayout,
  type StarCamera,
  type StarPaintLabels,
} from "./constellationGeometry.ts";
import { MONO_FONT, type StarPalette, type StarRgb } from "./constellationPalette.ts";
import {
  TAU,
  isDenseSwarmSystem,
  resolveMarkAnchor,
  type ConstellationScene,
  type LiveSatellitePosition,
  type OrbitalFrame,
  type StarPoint,
  type StarScreenRect,
} from "./constellationScene.ts";

export { STAR_PLATE_WIDTH } from "./constellationScene.ts";
export type { StarScreenRect } from "./constellationScene.ts";
export * from "./constellationGeometry.ts";
export * from "./constellationPalette.ts";

/* Pure Canvas 2D renderer for the full-screen 2D Astronomical Star-Chart Constellation.
 * Layer 1 (backdrop) is cached until resize/camera/theme changes; Layer 2 (live) renders
 * stars, orbital tracks, tapered comet wakes, nested sub-moons, de-overlapped labels, and filaments. */

export interface BackdropPaintOptions {
  readonly palette: StarPalette;
  readonly rich: boolean;
}

export interface StarCoreLogo {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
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
  readonly inspectorPort: StarPoint | null;
  readonly inspectorPortEdge?: "left" | "top";
  readonly labels: StarPaintLabels;
  readonly projectLogos?: ReadonlyMap<string, StarCoreLogo>;
  /** Decoded ClaudeVille portraits keyed by threadId for Tier 1 (Global CoS) and Tier 2 (Project CoS) star cores. */
  readonly threadPortraits?: ReadonlyMap<string, StarCoreLogo>;
  /** Measured screen-space DOM plate bounding rects for tether & collision-pill avoidance. */
  readonly plateRects?: ReadonlyArray<StarScreenRect>;
  /** Precomputed shared collision-pill layout so Canvas drawing & hit-testing share exact rects. */
  readonly collisionPillLayout?: CollisionPillLayout;
  /** Elapsed motion clock in seconds used by Overdrive photon pulses, compass rotation, and shockwaves. */
  readonly timeSec?: number | undefined;
}

export const STAR_LOGO_CLIP_INSET = 1.5;
export const STAR_LOGO_BOX_RATIO = 1.58;

function traceRoundedPolyline(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<StarPoint>,
  cornerRadius = TETHER_CORNER_RADIUS,
): void {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(cornerRadius, d1 * 0.4, d2 * 0.4);
    if (r < 1) {
      ctx.lineTo(cur.x, cur.y);
      continue;
    }
    const enterX = cur.x - ((cur.x - prev.x) / d1) * r;
    const enterY = cur.y - ((cur.y - prev.y) / d1) * r;
    const exitX = cur.x + ((next.x - cur.x) / d2) * r;
    const exitY = cur.y + ((next.y - cur.y) / d2) * r;
    ctx.lineTo(enterX, enterY);
    ctx.quadraticCurveTo(cur.x, cur.y, exitX, exitY);
  }
  const last = points.at(-1)!;
  ctx.lineTo(last.x, last.y);
}

function drawChamferedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number,
): void {
  const pts = chamferedRectPoints(x, y, width, height, cut);
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i]!;
    if (i === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  }
  ctx.closePath();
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

function paintStarCorePortrait(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  coreRadius: number,
  portrait: StarCoreLogo,
): boolean {
  if (!(portrait.width > 0 && portrait.height > 0)) return false;
  const clipR = Math.max(4, coreRadius - STAR_LOGO_CLIP_INSET);
  const diameter = clipR * 2;
  const scale = diameter / Math.min(portrait.width, portrait.height);
  const drawW = portrait.width * scale;
  const drawH = portrait.height * scale;

  ctx.save();
  try {
    ctx.beginPath();
    ctx.arc(cx, cy, clipR, 0, TAU);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(portrait.source, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
    return true;
  } catch {
    return false;
  } finally {
    ctx.restore();
  }
}

function paintStarCoreLogo(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  coreRadius: number,
  logo: StarCoreLogo,
): boolean {
  if (!(logo.width > 0 && logo.height > 0)) return false;
  const clipR = Math.max(4, coreRadius - STAR_LOGO_CLIP_INSET);
  const maxBox = clipR * STAR_LOGO_BOX_RATIO;
  const scale = maxBox / Math.max(logo.width, logo.height);
  const drawW = logo.width * scale;
  const drawH = logo.height * scale;

  ctx.save();
  try {
    ctx.beginPath();
    ctx.arc(cx, cy, clipR, 0, TAU);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(logo.source, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
    return true;
  } catch {
    return false;
  } finally {
    ctx.restore();
  }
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
  const bloomScale = rich ? 2.15 : 1;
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
  ctx.strokeStyle = rgba(tokens.cyan, rich ? 0.28 : 0.16);
  ctx.lineWidth = 1;
  ctx.stroke();

  // Layer 1a: deep star-dust parallax field (0.15x camera pan).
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

  // Layer 1b: subtly brighter midground star-dust parallax field (0.35x camera pan, deterministically seeded).
  let midSeed = 2718281829;
  const midRand = () => {
    midSeed = (Math.imul(midSeed, 1664525) + 1013904223) >>> 0;
    return midSeed / 4294967296;
  };
  const midStarCount = Math.min(64, Math.max(24, Math.round((width * height) / 26_000)));
  const midBoost = rich ? 1.4 : 1;
  for (let i = 0; i < midStarCount; i += 1) {
    const mx = (((midRand() * width + camera.panX * 0.35) % width) + width) % width;
    const my = (((midRand() * height + camera.panY * 0.35) % height) + height) % height;
    const mr = 0.85 + midRand() * 1.1;
    const tonePick = midRand();
    const color =
      tonePick > 0.78 ? tokens.cyan : tonePick > 0.62 ? tokens.brand : tokens.inkPrimary;
    const alpha = Math.min(0.84, (0.24 + midRand() * 0.4) * midBoost);
    ctx.fillStyle = rgba(color, alpha);
    ctx.beginPath();
    ctx.arc(mx, my, mr, 0, TAU);
    ctx.fill();
    if (mr > 1.72) {
      ctx.beginPath();
      ctx.moveTo(mx - 3, my);
      ctx.lineTo(mx + 3, my);
      ctx.moveTo(mx, my - 3);
      ctx.lineTo(mx, my + 3);
      ctx.strokeStyle = rgba(color, alpha * 0.45);
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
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
  headColor: StarRgb,
  rgba: StarPalette["rgba"],
  isMoon: boolean,
  rich: boolean,
  denseSwarm: boolean,
): void {
  if (wakeSpanRad <= 0.01) return;
  const effectiveSpan = rich
    ? Math.min(wakeSpanRad * 1.48, denseSwarm ? wakeSpanRad * 1.32 : 1.78)
    : wakeSpanRad;
  const segments = denseSwarm ? (rich ? 12 : 8) : rich ? 20 : 14;
  const baseWidth = isMoon ? (denseSwarm ? 2.2 : 2.8) : denseSwarm ? 3.0 : rich ? 5.2 : 4.2;
  const step = effectiveSpan / segments;

  // Overdrive adds a luminous outer plasma ribbon behind the primary tapered comet wake.
  if (rich) {
    const glowSegments = Math.max(5, Math.round(segments * 0.72));
    for (let i = 0; i < glowSegments; i += 1) {
      const a0 = angleRad + i * step;
      const a1 = angleRad + (i + 1.2) * step;
      const t = 1 - i / glowSegments;
      const falloff = t * t;
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius, a0, a1);
      ctx.strokeStyle = rgba(color, 0.36 * falloff * t);
      ctx.lineWidth = Math.max(1.4, baseWidth * 2.15 * falloff);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }

  for (let i = 0; i < segments; i += 1) {
    const a0 = angleRad + i * step;
    const a1 = angleRad + (i + 1.15) * step;
    const t = 1 - i / segments;
    const falloff = t * t;
    ctx.beginPath();
    ctx.arc(center.x, center.y, radius, a0, a1);
    ctx.strokeStyle = rgba(color, (rich ? 0.88 : 0.72) * falloff);
    ctx.lineWidth = Math.max(0.7, baseWidth * falloff);
    ctx.lineCap = "round";
    ctx.stroke();
  }

  // Overdrive hot inner head filament for a sharper luminous comet nose.
  if (rich) {
    const headSegments = Math.min(4, segments);
    for (let i = 0; i < headSegments; i += 1) {
      const a0 = angleRad + i * step;
      const a1 = angleRad + (i + 1.1) * step;
      const t = 1 - i / headSegments;
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius, a0, a1);
      ctx.strokeStyle = rgba(headColor, 0.52 * t * t);
      ctx.lineWidth = Math.max(0.6, baseWidth * 0.42 * t);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }
}

function paintSatelliteBody(
  ctx: CanvasRenderingContext2D,
  live: LiveSatellitePosition,
  options: LivePaintOptions,
  systemAlpha: number,
  denseSwarm: boolean,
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
      tokens.inkPrimary,
      rgba,
      isMoon,
      rich,
      denseSwarm,
    );
  }

  const orbR = isMoon ? (denseSwarm ? 3.8 : 4.4) : denseSwarm ? 4.5 : 6.4;
  const isAttention = mark.state === "needs_you" || mark.state === "paused";
  const isFailed = mark.state === "failed";

  if (isAttention) {
    const glowR = denseSwarm ? (rich ? 22 : 16) : rich ? 30 : 22;
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, glowR);
    glow.addColorStop(0, rgba(tokens.amber, rich ? 0.72 : 0.42));
    if (rich) {
      glow.addColorStop(0.45, rgba(tokens.amber, 0.26));
    }
    glow.addColorStop(1, rgba(tokens.amber, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, glowR, 0, TAU);
    ctx.fill();

    // Overdrive expanding concentric amber warning shockwave rings.
    if (rich) {
      const tSec = options.timeSec ?? 0;
      for (let wave = 0; wave < 2; wave += 1) {
        const phase = (tSec * 0.8 + wave * 0.5) % 1;
        const ringR = orbR + 5 + phase * (denseSwarm ? 16 : 26);
        const alpha = (1 - phase) * (1 - phase) * 0.78;
        if (alpha > 0.03) {
          ctx.beginPath();
          ctx.arc(point.x, point.y, ringR, 0, TAU);
          ctx.strokeStyle = rgba(tokens.amber, alpha);
          ctx.lineWidth = Math.max(0.75, 1.8 * (1 - phase));
          ctx.stroke();
        }
      }
    }

    drawDiamond(ctx, point.x, point.y, orbR + (denseSwarm ? 3.5 : 4.5));
    ctx.strokeStyle = rgba(tokens.amber, 0.85);
    ctx.lineWidth = denseSwarm ? 1.2 : 1.4;
    ctx.stroke();

    drawDiamond(ctx, point.x, point.y, orbR);
    ctx.fillStyle = rgba(tokens.amber, 0.96);
    ctx.fill();

    drawDiamond(ctx, point.x, point.y, orbR * 0.45);
    ctx.fillStyle = rgba(tokens.inkPrimary, 0.95);
    ctx.fill();
  } else if (isFailed) {
    const glowR = denseSwarm ? (rich ? 22 : 15) : rich ? 28 : 20;
    const glow = ctx.createRadialGradient(point.x, point.y, 2, point.x, point.y, glowR);
    glow.addColorStop(0, rgba(tokens.rose, rich ? 0.68 : 0.45));
    if (rich) {
      glow.addColorStop(0.5, rgba(tokens.rose, 0.22));
    }
    glow.addColorStop(1, rgba(tokens.rose, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, glowR, 0, TAU);
    ctx.fill();

    if (rich) {
      const tSec = options.timeSec ?? 0;
      const phase = (tSec * 0.95) % 1;
      const ringR = orbR + 4 + phase * (denseSwarm ? 14 : 22);
      ctx.beginPath();
      ctx.arc(point.x, point.y, ringR, 0, TAU);
      ctx.strokeStyle = rgba(tokens.rose, (1 - phase) * (1 - phase) * 0.78);
      ctx.lineWidth = Math.max(0.8, 1.7 * (1 - phase));
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + (denseSwarm ? 2.4 : 3), 0, TAU);
    ctx.strokeStyle = rgba(tokens.rose, 0.85);
    ctx.lineWidth = denseSwarm ? 1.2 : 1.4;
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
    ctx.lineWidth = denseSwarm ? 1.3 : 1.5;
    ctx.stroke();
  } else {
    const activeOrb = mark.angularSpeedRadPerSec > 0;
    const haloR =
      isSelected || isHovered
        ? orbR + (denseSwarm ? 9 : 12)
        : activeOrb
          ? orbR + (denseSwarm ? (rich ? 8 : 6.5) : rich ? 12 : 9)
          : orbR + (denseSwarm ? 3 : 4);
    const glow = ctx.createRadialGradient(point.x, point.y, 1, point.x, point.y, haloR);
    if (rich && activeOrb) {
      glow.addColorStop(0, rgba(tokens.inkPrimary, 0.35));
      glow.addColorStop(0.32, rgba(providerColor, 0.62));
      glow.addColorStop(0.68, rgba(providerColor, 0.18));
      glow.addColorStop(1, rgba(providerColor, 0));
    } else {
      glow.addColorStop(0, rgba(providerColor, activeOrb ? 0.52 : 0.24));
      glow.addColorStop(1, rgba(providerColor, 0));
    }
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(point.x, point.y, haloR, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(point.x, point.y, orbR + (denseSwarm ? 1.5 : 2), 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.9);
    ctx.fill();
    ctx.strokeStyle = rgba(providerColor, activeOrb || isSelected ? 0.9 : 0.45);
    ctx.lineWidth = isSelected || isHovered ? 1.8 : denseSwarm ? 1.05 : 1.2;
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

/** Paints the live layer and reports whether a visible Overdrive effect needs frames independently of orbit motion. */
export function paintConstellationLive(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scene: ConstellationScene,
  frame: OrbitalFrame,
  options: LivePaintOptions,
): boolean {
  let visibleEffects = false;
  const {
    palette,
    rich,
    camera,
    selectedId,
    selectedThreadId,
    focusedId,
    hoveredId,
    hoveredThreadId,
    inspectorPort,
    inspectorPortEdge,
    labels,
    projectLogos,
    threadPortraits,
    plateRects,
    collisionPillLayout,
    timeSec = 0,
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
    const arc = computeRepoSightlineArc(link, fromSys.coreRadius, toSys.coreRadius);
    if (arc === null) continue;
    const emphasized =
      selectedThreadId === link.fromThreadId ||
      selectedThreadId === link.toThreadId ||
      hoveredThreadId === link.fromThreadId ||
      hoveredThreadId === link.toThreadId;
    const alpha = selectedThreadId !== null && !emphasized ? 0.14 : emphasized ? 0.48 : 0.3;

    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([3, 6]);
    ctx.moveTo(arc.start.x, arc.start.y);
    ctx.quadraticCurveTo(arc.control.x, arc.control.y, arc.end.x, arc.end.y);
    ctx.strokeStyle = rgba(tokens.cyan, alpha);
    ctx.lineWidth = emphasized ? 1.35 : 1.05;
    ctx.stroke();

    // Crisp midpoint directional chevron aligned to the arc tangent.
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(arc.chevronLeft.x, arc.chevronLeft.y);
    ctx.lineTo(arc.chevronTip.x, arc.chevronTip.y);
    ctx.lineTo(arc.chevronRight.x, arc.chevronRight.y);
    ctx.strokeStyle = rgba(tokens.cyan, Math.min(0.92, alpha * 1.85));
    ctx.lineWidth = emphasized ? 1.45 : 1.15;
    ctx.lineCap = "round";
    ctx.stroke();

    // Overdrive traveling photon pulse along cross-repo sightlines.
    if (rich) {
      visibleEffects ||= visibleSightline(arc, camera, width, height);
      const { x: px, y: py } = arcPoint(arc, (timeSec * 0.48) % 1);
      ctx.beginPath();
      ctx.arc(px, py, emphasized ? 4.4 : 3.4, 0, TAU);
      ctx.fillStyle = rgba(tokens.cyan, 0.34);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px, py, emphasized ? 2.1 : 1.6, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, 0.96);
      ctx.fill();
    }
    ctx.restore();
  }

  for (const { link, arcs, arrow, pointAt } of commandSightlines(scene, camera, plateRects)) {
    const vector = commandVector(link, selectedThreadId, hoveredThreadId);
    const color = link.activeWatch ? tokens.cyan : tokens.brand;
    const start = arcs[0]!.start;
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash(vector.dash);
    ctx.moveTo(start.x, start.y);
    for (const { control, end } of arcs) ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
    if (arrow !== null) {
      ctx.moveTo(arrow[0].x, arrow[0].y);
      ctx.lineTo(arrow[1].x, arrow[1].y);
      ctx.lineTo(arrow[2].x, arrow[2].y);
    }
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (link.activeWatch) {
      ctx.strokeStyle = rgba(tokens.brand, vector.alpha * vector.haloAlpha);
      ctx.lineWidth = vector.haloWidth;
      ctx.stroke();
    }
    ctx.strokeStyle = rgba(color, vector.alpha);
    ctx.lineWidth = vector.width;
    ctx.stroke();

    if (
      rich &&
      options.timeSec !== undefined &&
      !vector.dimmed &&
      (link.activeWatch ||
        (link.kind === "launched" && systemByThread.get(link.toThreadId)?.severity === "active"))
    ) {
      visibleEffects ||= arcs.some((arc) => visibleSightline(arc, camera, width, height));
      const { x, y } = pointAt((timeSec * 0.44) % 1);
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, TAU);
      ctx.fillStyle = rgba(color, vector.alpha * 0.46);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 2.3, 0, TAU);
      ctx.fillStyle = rgba(tokens.inkPrimary, vector.alpha);
      ctx.fill();
    }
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

    if (sys.shellRadii.length === 0 && sys.chiefOfStaffScope === null) {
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
    } else if (sys.shellRadii.length > 0) {
      for (let s = 0; s < sys.shellRadii.length; s += 1) {
        const r = sys.shellRadii[s]!;
        const ringColor = s % 2 === 0 ? tokens.cyan : tokens.brand;
        const baseAlpha = isSystemSelected
          ? rich
            ? 0.62
            : 0.38
          : isSystemHovered
            ? rich
              ? 0.48
              : 0.32
            : rich
              ? 0.36
              : 0.22;
        const depthFade = Math.max(0.65, 1 - s * 0.08);
        if (rich) {
          ctx.beginPath();
          ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
          ctx.strokeStyle = rgba(ringColor, baseAlpha * depthFade * 0.34);
          ctx.lineWidth = s === 0 ? 4.2 : 3.2;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(sys.center.x, sys.center.y, r, 0, TAU);
        ctx.strokeStyle = rgba(ringColor, baseAlpha * depthFade);
        ctx.lineWidth = s === 0 ? (isSystemSelected ? 1.55 : 1.15) : isSystemSelected ? 1.25 : 0.95;
        ctx.stroke();
      }

      if (rich && sys.activeOrbitCount > 0) {
        const compassR = sys.shellRadii.at(-1)! + 8;
        const rot = timeSec * 0.28;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([12, 10, 3, 10]);
        ctx.arc(sys.center.x, sys.center.y, compassR, rot, rot + TAU * 0.82);
        ctx.strokeStyle = rgba(tokens.cyan, isSystemSelected ? 0.54 : 0.28);
        ctx.lineWidth = 1.15;
        ctx.stroke();
        ctx.restore();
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

    const auraR = sys.coreRadius * (rich ? 3.1 : 2);
    const aura = ctx.createRadialGradient(
      sys.center.x,
      sys.center.y,
      2,
      sys.center.x,
      sys.center.y,
      auraR,
    );
    if (rich) {
      aura.addColorStop(0, rgba(tokens.inkPrimary, sys.severity === "quiet" ? 0.22 : 0.42));
      aura.addColorStop(0.28, rgba(sevColor, sys.severity === "quiet" ? 0.3 : 0.56));
      aura.addColorStop(0.62, rgba(tokens.brand, 0.22));
      aura.addColorStop(1, rgba(tokens.brand, 0));
    } else {
      aura.addColorStop(0, rgba(sevColor, sys.severity === "quiet" ? 0.2 : 0.36));
      aura.addColorStop(0.5, rgba(tokens.brand, 0.14));
      aura.addColorStop(1, rgba(tokens.brand, 0));
    }
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, auraR, 0, TAU);
    ctx.fill();

    if (sys.chiefOfStaffScope !== null) {
      const bezel = commandBezel(sys);
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash(bezel.dash);
      ctx.lineDashOffset = bezel.offset;
      ctx.arc(sys.center.x, sys.center.y, bezel.radius, 0, TAU);
      ctx.strokeStyle = rgba(tokens.brand, 1);
      ctx.lineWidth = 2.6;
      ctx.stroke();
      ctx.setLineDash([]);
      if (bezel.inner !== null) {
        ctx.beginPath();
        ctx.arc(sys.center.x, sys.center.y, bezel.inner, 0, TAU);
        ctx.strokeStyle = rgba(tokens.cyan, 1);
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      ctx.beginPath();
      for (const [a, tip, b] of bezel.ticks) {
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(tip.x, tip.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.lineJoin = "miter";
      ctx.lineWidth = 2.6;
      ctx.stroke();
      ctx.restore();
    } else {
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
    }

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius, 0, TAU);
    ctx.fillStyle = rgba(tokens.canvas, 0.94);
    ctx.fill();

    const portrait =
      sys.chiefOfStaffScope !== null ? threadPortraits?.get(sys.threadId) : undefined;
    const logo = projectLogos?.get(sys.projectId);
    const drewCoreArt =
      (portrait !== undefined &&
        paintStarCorePortrait(ctx, sys.center.x, sys.center.y, sys.coreRadius, portrait)) ||
      (logo !== undefined &&
        paintStarCoreLogo(ctx, sys.center.x, sys.center.y, sys.coreRadius, logo));
    if (!drewCoreArt) {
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
    }

    ctx.beginPath();
    ctx.arc(sys.center.x, sys.center.y, sys.coreRadius, 0, TAU);
    ctx.strokeStyle = rgba(sevColor, isCoreSelected || isCoreHovered ? 1 : 0.85);
    ctx.lineWidth = isCoreSelected ? 2 : 1.5;
    ctx.stroke();

    // Double-stroked rose-edged amber warning bands for visible shared-edit chords.
    for (const chord of liveSystem.collisions) {
      const chordSelected = selectedId === chord.mark.id;
      const chordHovered = hoveredId === chord.mark.id;
      const emphasized = chordSelected || chordHovered;
      ctx.save();
      ctx.lineCap = "round";
      ctx.beginPath();
      for (const seg of chord.segments) {
        ctx.moveTo(seg.from.x, seg.from.y);
        ctx.quadraticCurveTo(seg.control.x, seg.control.y, seg.to.x, seg.to.y);
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = rgba(tokens.rose, emphasized ? 0.8 : 0.56);
      ctx.lineWidth = emphasized ? 5.2 : 4.2;
      ctx.stroke();

      ctx.beginPath();
      for (const seg of chord.segments) {
        ctx.moveTo(seg.from.x, seg.from.y);
        ctx.quadraticCurveTo(seg.control.x, seg.control.y, seg.to.x, seg.to.y);
      }
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = rgba(tokens.amber, emphasized ? 1 : 0.92);
      ctx.lineWidth = emphasized ? 2.2 : 1.7;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    const denseSwarm = isDenseSwarmSystem(sys.satellites.length);
    // Overdrive neon filaments & photon packets linking active parent satellites to child moons.
    if (rich && !denseSwarm) {
      for (const liveSat of liveSystem.satellites) {
        if (liveSat.mark.parentSeatId === null) continue;
        const pColor = palette.providerColor(liveSat.mark.providerKey);
        ctx.beginPath();
        ctx.moveTo(liveSat.center.x, liveSat.center.y);
        ctx.lineTo(liveSat.point.x, liveSat.point.y);
        ctx.strokeStyle = rgba(pColor, 0.38);
        ctx.lineWidth = 1.1;
        ctx.stroke();

        if (liveSat.mark.angularSpeedRadPerSec > 0) {
          const pkt = (timeSec * 1.15 + liveSat.angleRad * 0.2) % 1;
          const fx = liveSat.center.x + (liveSat.point.x - liveSat.center.x) * pkt;
          const fy = liveSat.center.y + (liveSat.point.y - liveSat.center.y) * pkt;
          ctx.beginPath();
          ctx.arc(fx, fy, 1.8, 0, TAU);
          ctx.fillStyle = rgba(tokens.inkPrimary, 0.92);
          ctx.fill();
        }
      }
    }
    for (const liveSat of liveSystem.satellites) {
      const state = liveSat.mark.state;
      if (
        rich &&
        !visibleEffects &&
        (state === "needs_you" || state === "paused" || state === "failed")
      ) {
        const point = worldToScreen(liveSat.point, camera);
        visibleEffects = visibleSegment(point, point, width, height, 38 * camera.zoom);
      }
      paintSatelliteBody(ctx, liveSat, options, dim, denseSwarm);
    }

    if (sys.overflowCollision !== null) {
      const ovCol = sys.overflowCollision;
      const ovColSelected =
        selectedId === ovCol.id ||
        ovCol.collisions.some((entry) => `path:${sys.threadId}:${entry.path}` === selectedId);
      const ovColHovered = hoveredId === ovCol.id;
      const badgeLabel = `!${ovCol.collisionCount}`;
      ctx.save();
      ctx.font = `700 9.5px ${MONO_FONT}`;
      const tw = ctx.measureText(badgeLabel).width;
      const pw = Math.max(24, tw + 12);
      const ph = 18;
      const bx = ovCol.point.x - pw / 2;
      const by = ovCol.point.y - ph / 2;
      drawChamferedRect(ctx, bx, by, pw, ph, 4);
      ctx.fillStyle = rgba(tokens.panel, 0.97);
      ctx.fill();
      ctx.strokeStyle = rgba(tokens.rose, ovColSelected || ovColHovered ? 1 : 0.9);
      ctx.lineWidth = ovColSelected || ovColHovered ? 2.2 : 1.7;
      ctx.stroke();
      drawChamferedRect(ctx, bx + 1.5, by + 1.5, pw - 3, ph - 3, 3);
      ctx.strokeStyle = rgba(tokens.amber, ovColSelected || ovColHovered ? 0.95 : 0.72);
      ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.fillStyle = rgba(tokens.amber, 1);
      ctx.textBaseline = "middle";
      ctx.fillText(badgeLabel, ovCol.point.x - tw / 2, ovCol.point.y + 0.5);
      ctx.restore();
    }

    if (sys.overflow !== null) {
      const ov = sys.overflow;
      const ovSelected = selectedId === ov.id;
      const ovHovered = hoveredId === ov.id;
      const hasHiddenCollision = sys.overflowCollision !== null;
      const label = `+${ov.count}`;
      ctx.font = `600 10.5px ${MONO_FONT}`;
      const tw = ctx.measureText(label).width;
      const pw = tw + 12;
      const ph = 20;
      drawRoundedRect(ctx, ov.point.x - pw / 2, ov.point.y - ph / 2, pw, ph, 5);
      ctx.fillStyle = rgba(tokens.panel, 0.96);
      ctx.fill();
      ctx.strokeStyle = hasHiddenCollision
        ? rgba(tokens.rose, ovSelected || ovHovered ? 1 : 0.82)
        : rgba(tokens.cyan, ovSelected || ovHovered ? 0.95 : 0.65);
      ctx.lineWidth = ovSelected || ovHovered ? 1.6 : 1.1;
      ctx.stroke();
      ctx.fillStyle = rgba(hasHiddenCollision ? tokens.amber : tokens.cyan, 0.98);
      ctx.textBaseline = "middle";
      ctx.fillText(label, ov.point.x - tw / 2, ov.point.y + 0.5);
    }

    ctx.restore();
  }

  ctx.restore(); // end world transform

  // 2. Screen-space label placement pass (avoids covering star cores, satellites, beacons, or edges).
  const measureCtxText = (text: string, font: string): number => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
  const pillLayout =
    collisionPillLayout ??
    computeCollisionPillLayout(
      frame,
      camera,
      width,
      height,
      labels.sharedEdit,
      plateRects,
      measureCtxText,
    );
  const { plateObstacles } = pillLayout;

  // Paint chamfered/notched shared-edit file-path pills using the shared de-overlapped screen rects.
  for (const pill of pillLayout.pills) {
    const isSystemSelected = selectedThreadId === pill.threadId;
    const dim = selectedThreadId !== null && !isSystemSelected ? 0.34 : 1;
    const chordSelected = selectedId === pill.id;
    const chordHovered = hoveredId === pill.id;
    const emphasized = chordSelected || chordHovered;
    const { midScreen, rect: pillRect, pathText, kickerWidth: kickerW, pathWidth: pathW } = pill;

    const pillCenterX = pillRect.x + pillRect.w / 2;
    const pillCenterY = pillRect.y + pillRect.h / 2;

    ctx.save();
    ctx.globalAlpha = dim;
    if (Math.hypot(pillCenterX - midScreen.x, pillCenterY - midScreen.y) > 8) {
      ctx.beginPath();
      ctx.moveTo(midScreen.x, midScreen.y);
      ctx.lineTo(pillCenterX, pillCenterY);
      ctx.strokeStyle = rgba(tokens.amber, 0.55);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    drawChamferedRect(ctx, pillRect.x, pillRect.y, pillRect.w, pillRect.h, 5);
    ctx.fillStyle = rgba(tokens.panel, 0.96);
    ctx.fill();
    ctx.strokeStyle = rgba(tokens.rose, emphasized ? 0.98 : 0.78);
    ctx.lineWidth = emphasized ? 1.8 : 1.3;
    ctx.stroke();

    drawChamferedRect(ctx, pillRect.x + 1.5, pillRect.y + 1.5, pillRect.w - 3, pillRect.h - 3, 4);
    ctx.strokeStyle = rgba(tokens.amber, emphasized ? 0.95 : 0.65);
    ctx.lineWidth = 0.8;
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.font = COLLISION_KICKER_FONT;
    ctx.fillStyle = rgba(tokens.rose, 0.96);
    ctx.fillText(labels.sharedEdit, pillCenterX - kickerW / 2, pillRect.y + 8.5);
    ctx.font = COLLISION_PATH_FONT;
    ctx.fillStyle = rgba(tokens.amber, 0.98);
    ctx.fillText(pathText, pillCenterX - pathW / 2, pillRect.y + 19);
    ctx.restore();
  }

  // Paint de-overlapped satellite callouts & compact +N urgent overflow badges.
  const { callouts: satelliteCallouts, urgentBadges } = computeSatelliteCalloutLayout(
    scene,
    frame,
    camera,
    width,
    height,
    pillLayout,
    {
      selectedId,
      selectedThreadId,
      focusedId,
      hoveredId,
      hoveredThreadId,
      labels,
      measureTextWidth: measureCtxText,
    },
  );
  for (const callout of satelliteCallouts) {
    const { mark, text, rect, padX, isMoon, isAttention, isFailed, isInteractive, dimmed } =
      callout;
    const providerColor = palette.providerColor(mark.providerKey);
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.34 : 1;
    drawRoundedRect(ctx, rect.x, rect.y, rect.w, rect.h, 4);
    ctx.fillStyle = rgba(tokens.panel, isAttention || isFailed || isInteractive ? 0.94 : 0.84);
    ctx.fill();
    ctx.strokeStyle = isAttention
      ? rgba(tokens.amber, 0.72)
      : isFailed
        ? rgba(tokens.rose, 0.72)
        : rgba(providerColor, isInteractive ? 0.72 : 0.28);
    ctx.lineWidth = isInteractive ? 1.2 : 1;
    ctx.stroke();

    ctx.font = `500 ${isMoon ? 9.5 : 10.5}px ${MONO_FONT}`;
    ctx.fillStyle = isAttention
      ? rgba(tokens.amber, 0.98)
      : isFailed
        ? rgba(tokens.rose, 0.98)
        : rgba(tokens.inkPrimary, isInteractive ? 0.98 : 0.88);
    ctx.textBaseline = "middle";
    ctx.fillText(text, rect.x + padX, rect.y + rect.h / 2 + 0.5);
    ctx.restore();
  }
  for (const badge of urgentBadges) {
    const toneColor = badge.hasFailed ? tokens.rose : tokens.amber;
    ctx.save();
    ctx.globalAlpha = badge.dimmed ? 0.34 : 1;
    drawRoundedRect(ctx, badge.rect.x, badge.rect.y, badge.rect.w, badge.rect.h, 4);
    ctx.fillStyle = rgba(tokens.panel, 0.96);
    ctx.fill();
    ctx.strokeStyle = rgba(toneColor, 0.78);
    ctx.lineWidth = 1.1;
    ctx.stroke();

    ctx.font = `600 9.5px ${MONO_FONT}`;
    ctx.fillStyle = rgba(toneColor, 0.98);
    ctx.textBaseline = "middle";
    ctx.fillText(badge.text, badge.rect.x + badge.padX, badge.rect.y + badge.rect.h / 2 + 0.5);
    ctx.restore();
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
        const route = computeInspectorTetherRoute(
          screenPos,
          anchor.half,
          inspectorPort,
          plateObstacles,
          width,
          height,
          inspectorPortEdge,
        );

        ctx.save();
        ctx.lineCap = "round";
        traceRoundedPolyline(ctx, route.points);
        ctx.strokeStyle = rgba(tokens.cyan, 0.24);
        ctx.lineWidth = 4;
        ctx.stroke();

        traceRoundedPolyline(ctx, route.points);
        ctx.strokeStyle = rgba(tokens.cyan, 0.9);
        ctx.lineWidth = 1.45;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(route.port.x, route.port.y, 3.2, 0, TAU);
        ctx.fillStyle = rgba(tokens.cyan, 1);
        ctx.fill();

        if (rich && route.points.length >= 2) {
          let totalLen = 0;
          const segLens: number[] = [];
          for (let i = 1; i < route.points.length; i += 1) {
            const len = Math.hypot(
              route.points[i]!.x - route.points[i - 1]!.x,
              route.points[i]!.y - route.points[i - 1]!.y,
            );
            segLens.push(len);
            totalLen += len;
          }
          if (totalLen > 12) {
            visibleEffects ||= route.points.some(
              (point, i) => i > 0 && visibleSegment(route.points[i - 1]!, point, width, height, 5),
            );
            let dist = ((timeSec * 0.95) % 1) * totalLen;
            for (let i = 0; i < segLens.length; i += 1) {
              const len = segLens[i]!;
              if (dist <= len || i === segLens.length - 1) {
                const ratio = len > 0 ? Math.min(1, dist / len) : 0;
                const a = route.points[i]!;
                const b = route.points[i + 1]!;
                const px = a.x + (b.x - a.x) * ratio;
                const py = a.y + (b.y - a.y) * ratio;
                ctx.beginPath();
                ctx.arc(px, py, 5, 0, TAU);
                ctx.fillStyle = rgba(tokens.cyan, 0.42);
                ctx.fill();
                ctx.beginPath();
                ctx.arc(px, py, 2.2, 0, TAU);
                ctx.fillStyle = rgba(tokens.inkPrimary, 0.98);
                ctx.fill();
                break;
              }
              dist -= len;
            }
          }
        }
        ctx.restore();
      }
    }
  }

  ctx.restore();
  return visibleEffects;
}

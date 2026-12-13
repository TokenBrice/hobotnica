import {
  CREST_DISC,
  GLYPH_ARMS,
  GLYPH_COLUMNS,
  GLYPH_PROMPT,
  GLYPH_ROWS,
  HOBOTNICA_GLYPH,
  glyphArmAlpha,
  glyphCellBox,
  glyphCellCenter,
  type GlyphCell,
} from "./hobotnicaGlyph.ts";
import {
  computeSectorCavities,
  resolveOrbitDensity,
  resolveOrbitHighlight,
  type OrbitCutawayWindow,
  type OrbitDensity,
  type OrbitHighlight,
  type OrbitPaneSlot,
  type OrbitSectorCavity,
} from "./orbitCutaway.ts";
import {
  ORBIT_CX,
  ORBIT_CY,
  ORBIT_DROP,
  ORBIT_LIFT,
  ORBIT_RADIUS,
  ORBIT_TILT,
  type OrbitCurve,
  type OrbitPoint,
  type OrbitScene,
  type OrbitSeatMark,
  type OrbitSeverity,
} from "./orbitScene.ts";

/* Canvas 2D port of the Nightrunner depth study. Every stroke is seeded and procedural, so a
 * repaint is identical; paints happen only on invalidation, never on a timer. */

export interface OrbitRgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface OrbitPaletteTokens {
  readonly cyan: OrbitRgb;
  readonly brand: OrbitRgb;
  readonly amber: OrbitRgb;
  readonly rose: OrbitRgb;
  readonly mint: OrbitRgb;
}

const hex = (value: string): OrbitRgb => ({
  r: Number.parseInt(value.slice(1, 3), 16),
  g: Number.parseInt(value.slice(3, 5), 16),
  b: Number.parseInt(value.slice(5, 7), 16),
});

/** Nightrunner token defaults; the study palette is tuned against these. */
export const DEFAULT_ORBIT_TOKENS: OrbitPaletteTokens = {
  cyan: hex("#2ef2ff"),
  brand: hex("#c45aff"),
  amber: hex("#ffc857"),
  rose: hex("#ff3b6b"),
  mint: hex("#28f5a3"),
};

/** Hex, rgb() and rgba() in comma or space syntax; anything else resolves through the DOM. */
export function parseCssColor(raw: string): OrbitRgb | null {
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
    const channel = (part: string) => Math.max(0, Math.min(255, Math.round(Number(part))));
    return { r: channel(fn[1]!), g: channel(fn[2]!), b: channel(fn[3]!) };
  }
  return null;
}

interface Hsl {
  readonly h: number;
  readonly s: number;
  readonly l: number;
}

function toHsl({ r, g, b }: OrbitRgb): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === rn
      ? (gn - bn) / d + (gn < bn ? 6 : 0)
      : max === gn
        ? (bn - rn) / d + 2
        : (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

function fromHsl({ h, s, l }: Hsl): OrbitRgb {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hue < 60
      ? [c, x, 0]
      : hue < 120
        ? [x, c, 0]
        : hue < 180
          ? [0, c, x]
          : hue < 240
            ? [0, x, c]
            : hue < 300
              ? [x, 0, c]
              : [c, 0, x];
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

export interface OrbitPalette {
  /** CSS colour for a study hex at the given alpha, re-tinted to the active theme. */
  readonly css: (studyHex: string, alpha?: number) => string;
}

/* Study hues for the semantic voices; these follow the status tokens directly. */
const STUDY_AMBER = "#ffbd54";
const STUDY_MINT = "#4ef1b7";
const STUDY_ROSE = "#ff4f7b";

/** Cyan-family study colours rotate with --syn-cyan, violet-family ones with --accent-brand. */
export function createOrbitPalette(
  tokens: OrbitPaletteTokens = DEFAULT_ORBIT_TOKENS,
): OrbitPalette {
  const baseCyan = toHsl(DEFAULT_ORBIT_TOKENS.cyan);
  const baseBrand = toHsl(DEFAULT_ORBIT_TOKENS.brand);
  const cyan = toHsl(tokens.cyan);
  const brand = toHsl(tokens.brand);
  const shift = (base: Hsl, target: Hsl) => ({
    dh: target.h - base.h,
    ds: base.s === 0 ? 1 : target.s / base.s,
  });
  const cyanShift = shift(baseCyan, cyan);
  const brandShift = shift(baseBrand, brand);
  const cache = new Map<string, OrbitRgb>();
  const resolve = (studyHex: string): OrbitRgb => {
    const cached = cache.get(studyHex);
    if (cached !== undefined) return cached;
    let rgb: OrbitRgb;
    if (studyHex === STUDY_AMBER) rgb = tokens.amber;
    else if (studyHex === STUDY_MINT) rgb = tokens.mint;
    else if (studyHex === STUDY_ROSE) rgb = tokens.rose;
    else {
      const source = toHsl(hex(studyHex));
      const family = source.h >= 232 && source.h < 330 ? brandShift : cyanShift;
      rgb = fromHsl({
        h: source.h + family.dh,
        s: Math.max(0, Math.min(1, source.s * family.ds)),
        l: source.l,
      });
    }
    cache.set(studyHex, rgb);
    return rgb;
  };
  return {
    css: (studyHex, alpha = 1) => {
      const { r, g, b } = resolve(studyHex);
      return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${Math.max(0, alpha)})`;
    },
  };
}

/* Study constants. */
const C = "#44f5ff";
const V = "#ba80ff";
const A = STUDY_AMBER;
const G = STUDY_MINT;
const RO = STUDY_ROSE;
const B = "#709fff";
const W = "#efffff";

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

type Vec = readonly [number, number];

export interface OrbitPaintOptions {
  readonly palette: OrbitPalette;
  /** Backing-store pixels per artboard unit. */
  readonly pixelScale: number;
  /** Overdrive adds rim detail, reflections and stronger bloom. */
  readonly rich: boolean;
}

function createPen(ctx: CanvasRenderingContext2D, options: OrbitPaintOptions) {
  const { palette, pixelScale } = options;
  const tilt = ORBIT_TILT;
  const glowScale = (options.rich ? 1.6 : 1) * pixelScale;
  let state = 730127;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pt = (r: number, t: number, d = 0): Vec => [
    r * Math.cos(t * DEG),
    r * tilt * Math.sin(t * DEG) + d,
  ];
  const stroke = (color: string, w = 1, op = 1, glow = 0) => {
    ctx.globalAlpha = Math.max(0, Math.min(1, op));
    ctx.strokeStyle = palette.css(color);
    ctx.lineWidth = w;
    if (glow > 0) {
      ctx.shadowBlur = glow * glowScale;
      ctx.shadowColor = palette.css(color);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  };
  const path = (points: ReadonlyArray<Vec>, color: string, w = 1, op = 1, glow = 0) => {
    ctx.beginPath();
    for (const [x, y] of points) ctx.lineTo(x, y);
    stroke(color, w, op, glow);
  };
  const arc = (r: number, a: number, b: number, color: string, w = 1, op = 1, glow = 0, d = 0) => {
    ctx.beginPath();
    ctx.ellipse(0, d, r, r * tilt, 0, a * DEG, b * DEG);
    stroke(color, w, op, glow);
  };
  const dot = (x: number, y: number, r: number, color: string, op = 1) => {
    ctx.globalAlpha = Math.max(0, Math.min(1, op));
    ctx.fillStyle = palette.css(color);
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0, r), 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;
  };
  const flare = (x: number, y: number, rx: number, ry: number, color: string, op: number) => {
    if (rx <= 0 || ry <= 0) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(rx, ry);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, palette.css(color));
    gradient.addColorStop(0.35, palette.css(color, 0.4));
    gradient.addColorStop(1, palette.css(color, 0));
    ctx.globalAlpha = Math.max(0, Math.min(1, op));
    ctx.fillStyle = gradient;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  };
  const line = (r: number, r2: number, a: number, color: string, w: number, op: number, y = 0) =>
    path([pt(r, a, y), pt(r2, a, y)], color, w, op);
  const curve = (
    p0: Vec,
    p1: Vec,
    p2: Vec,
    p3: Vec,
    color: string,
    width: number,
    op: number,
    glow = 0,
  ) => {
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.bezierCurveTo(p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]);
    stroke(color, width, op, glow);
  };
  const node = ([x, y]: Vec, sides: number, r: number, color: string, bright: boolean) => {
    ctx.save();
    ctx.translate(x, y);
    const vertex = (index: number, radius: number) => {
      const a = (index * TAU) / sides;
      ctx.lineTo(radius * Math.sin(a), -radius * Math.cos(a));
    };
    ctx.beginPath();
    for (let i = 0; i < sides; i += 1) vertex(i, r);
    ctx.closePath();
    ctx.fillStyle = palette.css("#030c1a");
    ctx.fill();
    stroke("#02071c", 4.5);
    stroke(color, bright ? 2.6 : 1.8, 1, bright ? 12 : 4);
    if (sides === 6) {
      for (const [i, light] of [0.54, 0.24, 0.09, 0.18, 0.36, 0.81].entries()) {
        ctx.beginPath();
        vertex(i, r - 1);
        vertex(i + 1, r - 1);
        vertex(i + 1, r - 5);
        vertex(i, r - 5);
        ctx.fillStyle = palette.css(color, light);
        ctx.fill();
      }
    }
    dot(0, 0, r * 0.38, color);
    dot(-r * 0.08, -r * 0.12, r * 0.17, W, 0.88);
    ctx.restore();
  };
  return {
    ctx,
    tilt,
    rand,
    pt,
    stroke,
    path,
    arc,
    dot,
    flare,
    line,
    curve,
    node,
    css: palette.css,
    glow: glowScale,
  };
}

type Pen = ReturnType<typeof createPen>;

/** Clears the surface and maps artboard units onto it; `origin` is the surface's device offset. */
function begin(
  ctx: CanvasRenderingContext2D,
  pixelScale: number,
  origin: { readonly x: number; readonly y: number } = { x: 0, y: 0 },
) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(
    pixelScale,
    0,
    0,
    pixelScale,
    ORBIT_CX * pixelScale - origin.x,
    ORBIT_CY * pixelScale - origin.y,
  );
}

/** Bake the full-width field once. WebKitGTK otherwise blends the gradient stack on every selection. */
export function paintOrbitField(
  ctx: CanvasRenderingContext2D,
  options: OrbitPaintOptions,
  scale: number,
): void {
  const { width, height } = ctx.canvas;
  const { rich } = options;
  const { css, flare } = createPen(ctx, options);
  ctx.clearRect(0, 0, width, height);
  const pitch = 48 * scale;
  ctx.fillStyle = css(B, rich ? 0.065 : 0.05);
  for (let x = ((width + pitch) / 2) % pitch; x < width; x += pitch)
    ctx.fillRect(Math.floor(x), 0, 1, height);
  for (let y = ((height + pitch) / 2) % pitch; y < height; y += pitch)
    ctx.fillRect(0, Math.floor(y), width, 1);

  const horizon = ctx.createLinearGradient(0, 0, width, 0);
  horizon.addColorStop(0, css(C, 0));
  horizon.addColorStop(0.18, css(C, rich ? 0.22 : 0.15));
  horizon.addColorStop(0.82, css(V, rich ? 0.22 : 0.15));
  horizon.addColorStop(1, css(V, 0));
  ctx.fillStyle = horizon;
  ctx.fillRect(0, Math.floor(height / 2), width, 1);

  ctx.save();
  ctx.scale(width, height);
  flare(0.5, 0.5, 0.5, 0.44, B, rich ? 0.18 : 0.14);
  flare(rich ? 0.2 : 0.22, 0.46, 0.36, 0.48, C, rich ? 0.12 : 0.085);
  flare(rich ? 0.8 : 0.78, 0.54, 0.36, 0.48, V, rich ? 0.14 : 0.105);
  ctx.restore();
  for (const horizontal of [true, false]) {
    const edge = ctx.createLinearGradient(0, 0, horizontal ? width : 0, horizontal ? 0 : height);
    const span = Math.min(0.5, (96 * scale) / (horizontal ? width : height));
    edge.addColorStop(0, "rgba(0,0,0,0.26)");
    edge.addColorStop(span, "transparent");
    edge.addColorStop(1 - span, "transparent");
    edge.addColorStop(1, "rgba(0,0,0,0.26)");
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, width, height);
  }
}

/** Static material. All fleet marks are composited above it on a separate surface. */
export function paintOrbitShell(ctx: CanvasRenderingContext2D, options: OrbitPaintOptions): void {
  begin(ctx, options.pixelScale);
  const pen = createPen(ctx, options);
  paintAtmosphere(pen, options.rich);
  ctx.save();
  ctx.translate(0, ORBIT_DROP);
  paintBase(pen, options.rich);
  ctx.restore();
  paintProjector(pen, options.rich);
  paintSuspension(pen, options.rich);

  // Feather the shell once in device pixels, leaving live marks and labels at full opacity.
  const { width, height } = ctx.canvas;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
  ctx.globalCompositeOperation = "destination-in";
  for (const horizontal of [true, false]) {
    const edge = ctx.createLinearGradient(0, 0, horizontal ? width : 0, horizontal ? 0 : height);
    edge.addColorStop(0, "transparent");
    edge.addColorStop(horizontal ? 0.08 : 0.04, "black");
    edge.addColorStop(horizontal ? 0.92 : 0.94, "black");
    edge.addColorStop(1, "transparent");
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.globalCompositeOperation = "source-over";
}

function paintAtmosphere(pen: Pen, rich: boolean) {
  const { ctx, rand, path, arc, dot, flare, pt } = pen;
  flare(-165, -72, 517, 358, "#093d85", 0.52);
  flare(180, -26, 464, 355, "#3c0d85", 0.48);
  ctx.globalCompositeOperation = "lighter";
  for (let i = -22; i <= 22; i += 1)
    path(
      [
        [i * 13, -220],
        [i * 87, 390],
      ],
      "#2454b5",
      1,
      0.19,
    );
  for (let i = 0; i < 32; i += 1) {
    const y = -220 + Math.pow(i / 31, 1.6) * 600;
    path(
      [
        [-500, y],
        [500, y],
      ],
      "#305cbe",
      1,
      0.14,
    );
  }
  for (let i = 0; i < (rich ? 2300 : 1500); i += 1) {
    const x = rand() * 1000 - 500;
    const y = rand() * 740 - 370;
    const size = rand() ** 6;
    dot(x, y, 0.33 + size * 1.05, i % 3 ? B : V, 0.12 + rand() * 0.55);
    if (size > 0.94) flare(x, y, 8, 6, i % 3 ? B : V, 0.2);
  }
  for (const side of [-1, 1]) {
    const tone = side < 0 ? C : V;
    flare(side * 351, 3, 198, 105, tone, 0.08);
    flare(side * 132, 288, 276, 64, side < 0 ? "#0576f1" : "#6e36f2", 0.26);
    for (let i = 0; i < 32; i += 1) {
      const strip: Vec[] = [];
      for (let j = 0; j <= 62; j += 1) {
        const x = side * (276 + j * 4);
        const t = x / 500;
        const f = i / 32;
        const wave =
          Math.sin(t * 13 + f * 3) * 21 +
          Math.cos(t * 7 - f * 5) * 48 +
          Math.sin(t * 27 + f * 5) * 10;
        const y = 78 + f * 50 + wave * Math.abs(t) ** 1.6 - 90 * Math.abs(t);
        strip.push([x, y]);
        if (i % 3 === 0 && j % 2 === 0) dot(x, y, 0.55 + rand() * 0.6, tone, 0.46);
      }
      path(strip, tone, i % 8 ? 0.6 : 1, i % 8 ? 0.14 : 0.42);
    }
  }

  // A split upper rim, with sight lines down to the same azimuth on the chassis.
  for (const a of [196, 226, 256, 286, 316]) {
    const color = a < 256 ? C : V;
    const top = -66;
    band(pen, 351, 351, top, ORBIT_DROP - top, a, a + 28, pen.css(color, 0.032));
    band(pen, 351, 351, top, 9, a, a + 28, pen.css(color, 0.08));
    for (const offset of [1, 22]) {
      const start = a + offset;
      const end = start + (offset === 1 ? 0.5 : 2.5);
      band(pen, 351, 351, top, ORBIT_DROP - top, start, end, pen.css(color, 0.055));
    }
    arc(351, a, a + 28, color, 1.1, 0.43, 0, top);
    arc(344, a + 1, a + 27, B, 0.8, 0.39, 0, top);
    arc(351, a + 4, a + 14, color, 3, 0.54, 6, top);
    for (let i = 0; i <= 28; i += 1) {
      if (i % 7 === 0)
        path([pt(351, a + i, top), pt(351, a + i, ORBIT_DROP)], color, 0.8, i % 14 ? 0.1 : 0.24);
      if (rich)
        path(
          [pt(351, a + i, top + 10), pt(351, a + i, top + 14 + 4 * Math.sin((i / 28) * Math.PI))],
          color,
          1.4,
          0.42,
        );
      if (rich || i % 2 === 0)
        pen.line(354, i % 7 ? 358 : 364, a + i, color, 1, i % 7 ? 0.3 : 0.6, top);
    }
  }
  flare(-168, -188, 219, 108, "#0086ee", rich ? 0.46 : 0.29);
  flare(168, -188, 219, 108, "#6f2aff", rich ? 0.5 : 0.34);
  flare(0, -219, 321, 60, "#325afd", rich ? 0.49 : 0.32);
  flare(0, -219, 436, 2, "#4f95ff", 0.54);
  ctx.globalCompositeOperation = "source-over";
}

// Concentric ellipses form a flange. An equal-radius pair offset vertically forms its wall.
function band(
  pen: Pen,
  outer: number,
  inner: number,
  y: number,
  depth: number,
  from: number,
  to: number,
  material: string | CanvasGradient,
) {
  const { ctx, tilt } = pen;
  ctx.beginPath();
  ctx.ellipse(0, y, outer, outer * tilt, 0, from * DEG, to * DEG);
  ctx.ellipse(0, y + depth, inner, inner * tilt, 0, to * DEG, from * DEG, true);
  ctx.closePath();
  ctx.fillStyle = material;
  ctx.fill();
}

// Broad grazing reflections across adjoining panels share a single light source.
function titanium(pen: Pen, radius: number, opacity: number) {
  const gradient = pen.ctx.createRadialGradient(
    -radius * 1.4,
    0,
    0,
    -radius * 1.4,
    0,
    radius * 2.5,
  );
  for (const [at, color] of [
    [0.16, "#09112c"],
    [0.21, "#205394"],
    [0.24, "#609ede"],
    [0.25, "#194273"],
    [0.37, "#081531"],
    [0.58, "#242c6c"],
    [0.66, "#10112f"],
    [0.84, "#4b3895"],
    [0.87, "#8374e7"],
    [0.9, "#362367"],
    [1, "#100923"],
  ] as const)
    gradient.addColorStop(at, pen.css(color, opacity));
  return gradient;
}

function paintRetainers(pen: Pen, metal: CanvasGradient, rich: boolean) {
  const { ctx, css, pt, path, line } = pen;
  for (const a of [45, 135, 225, 315]) {
    const tone = a === 135 || a === 225 ? C : V;
    const plate = (y: number, fill: string | CanvasGradient) => {
      ctx.beginPath();
      for (const [r, t] of [
        [338, -3],
        [363, -3],
        [369, -4],
        [385, -4],
        [395, -2.6],
        [395, 2.6],
        [385, 4],
        [369, 4],
        [363, 3],
        [338, 3],
      ] as const) {
        ctx.lineTo(...pt(r, a + t, y));
      }
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.fillStyle = css("#05091d", 0.45);
      ctx.fill();
      pen.stroke("#03051a", 2);
    };
    plate(8, css("#111635"));
    plate(-2, metal);
    path(
      [
        pt(363, a - 3, -2),
        pt(369, a - 4, -2),
        pt(385, a - 4, -2),
        pt(395, a - 2.6, -2),
        pt(395, a + 2.6, -2),
      ],
      tone,
      1.3,
      0.94,
    );
    for (let j = -2; j <= 2; j += 1) {
      const t = a + j * 0.93;
      line(367, 388, t, "#02051d", 3.3, 0.96, -2);
      if (rich) line(380, 388, t, tone, 1.6, 0.76, -2);
    }
    pen.arc(351, a - 2.5, a + 2.5, "#03051b", 7, 1, 0, -2);
    pen.arc(351, a - 2, a + 2, tone, 2.2, 0.9, 4, -2);
  }
}

function paintBase(pen: Pen, rich: boolean) {
  const { ctx, css, pt, rand, arc, path, line, flare } = pen;
  const metal = titanium(pen, 355, 1);
  const black = css("#04091a");
  const violet = "#915aff";
  // Stepped underside, continuous luminous gasket, then the recessed ribbed wall.
  band(pen, 345, 345, 0, 42, 0, 180, black);
  arc(345, 0, 180, V, 1.6, 0.62, 7, 42);
  arc(345, 0, 180, violet, 5, 0.65, 10, 36);
  band(pen, 355, 355, 0, 30, 0, 180, metal);
  band(pen, 355, 355, 6, 19, 0, 180, css("#02051b", 0.79));
  for (let j = 0; j < 240; j += 1) {
    const a = j * 0.75;
    path([pt(355, a, 7), pt(355, a, 23)], j % 4 ? B : V, 1.2, j % 4 ? 0.38 : 0.74);
  }
  arc(355, 0, 180, V, 1.2, 0.88, 0, 30);
  arc(355, 0, 180, violet, 2, 0.92, 6, 23);
  for (let a = 0; a < 180; a += 30) {
    band(pen, 357, 357, 0, 28, a + 3, a + 25, metal);
    arc(357, a + 3, a + 25, B, 1.25, 0.75, 0, 27);
    arc(357, a + 3, a + 25, "#040821", 9, 0.94, 0, 14);
    arc(357, a + 4, a + 24, a < 90 ? V : C, 2.2, 0.94, 6, 14);
    if (rich) {
      for (let j = 0; j < 9; j += 1) {
        const t = a + 17 + j * 0.78;
        path([pt(357, t, 19), pt(357, t + 0.45, 25)], "#080a1a", 2, 0.84);
      }
    }
  }
  band(pen, 357, 293, 0, 0, 0, 360, black);
  for (let a = 0; a < 360; a += 30) {
    const color = a >= 90 && a < 270 ? C : V;
    band(pen, 357, 335, 0, 0, a + 0.6, a + 29.4, metal);
    arc(357, a + 0.6, a + 29.4, color, 1.3, 0.85);
    arc(335, a + 0.6, a + 29.4, B, 1, 0.9);
    arc(350, a + 2, a + 28, "#04091a", 6, 0.94);
    arc(350, a + 3, a + 16, color, 2, 0.98, 6);
    line(334, 357, a + 0.6, W, 1.2, 0.65);
    for (let i = 0; i < 30; i += 1) {
      line(361, i % 5 ? 366 : i % 15 ? 370 : 378, a + i, B, i % 5 ? 1 : 1.8, i % 5 ? 0.46 : 0.85);
      if (i > 0) line(336, i % 5 ? 340 : 344, a + i, W, 1, i % 5 ? 0.35 : 0.7);
    }
  }
  arc(360, 0, 360, B, 1, 0.55);
  paintRetainers(pen, metal, rich);
  arc(331, 0, 360, violet, 2, 0.91, 7);
  arc(ORBIT_RADIUS.project, 0, 360, B, 1, 0.38);
  arc(309, 0, 360, B, 1, 0.47);
  for (let i = 0; i < 144; i += 1) {
    const a = i * 2.5;
    band(
      pen,
      306,
      i % 6 ? 298 : 294,
      0,
      0,
      a + 0.12,
      a + 2.26,
      css(i % 6 ? B : V, 0.21 + rand() * 0.32),
    );
  }
  band(pen, 294, 1, 0, 0, 0, 360, css("#050a22", 0.9));
  flare(-164, -25, 211, 172, "#093469", 0.68);
  flare(178, -12, 206, 180, "#391479", 0.61);
  for (let i = 0; i < 48; i += 1) line(88, 294, i * 7.5, B, 0.9, i % 6 ? 0.15 : 0.39);
  for (const r of [136, 147, ORBIT_RADIUS.seat, 174, 201, 221, ORBIT_RADIUS.thread, 245, 277, 291])
    arc(r, 0, 360, r % 2 ? B : C, 1, r === ORBIT_RADIUS.thread ? 0.5 : 0.26);
  for (let j = 0; j < 4; j += 1) {
    const a = j * 90;
    line(110, 312, a, C, 1, 0.44);
    arc(285, a + 2, a + 43, V, 1.4, 0.56);
    arc(215, a + 2, a + 67, C, 1, 0.46);
    for (const s of [1, -1]) {
      path([pt(334, a + s * 2.4), pt(324, a + s * 1.5), pt(324, a + s * 4)], C, 1.6, 0.74);
    }
  }
  ctx.globalCompositeOperation = "lighter";
  for (const s of [-1, 1]) {
    const tone = s < 0 ? C : V;
    flare(s * 324, 0, 180, 2.5, tone, 0.4);
    const [sx, sy] = pt(350, s < 0 ? 218 : 322);
    flare(sx, sy, 127, 3, tone, 0.67);
    flare(sx, sy, 41, 10, tone, 0.28);
    flare(sx, sy, 4, 4, W, 0.94);
    flare(s * 324, 0, 91, 78, tone, 0.14);
    const [x, y] = pt(357, s < 0 ? 143 : 37, 14);
    flare(x, y, 87, 31, tone, rich ? 0.32 : 0.19);
    flare(x, y, 87, 1.7, W, 0.56);
  }
  ctx.globalCompositeOperation = "source-over";
}

function paintProjector(pen: Pen, rich: boolean) {
  const { arc, ctx, pt, path, flare, css, dot, rand } = pen;
  const metal = titanium(pen, 112, 0.94);
  const ink = css("#050724");
  flare(0, 89, 181, 92, "#020415", 0.98);
  flare(0, 105, 165, 65, "#541bff", 0.5);
  band(pen, 114, 114, 40, 22, 0, 180, metal);
  arc(114, 0, 180, V, 1.7, 0.84, 6, 62);
  arc(114, 0, 180, "#0b082c", 9, 0.94, 0, 53);
  arc(114, 0, 180, V, 2, 0.96, 7, 53);
  band(pen, 114, 1, 40, 0, 0, 360, ink);
  arc(114, 0, 360, B, 1, 0.95, 0, 40);
  for (let i = 0; i < 72; i += 1) {
    const a = i * 5;
    band(pen, 111, 99, 40, 0, a + 0.4, a + 4.6, metal);
    pen.line(101, 108, a + 2.5, i % 3 ? V : W, 1.25, 0.76, 40);
  }
  arc(96, 0, 360, C, 2, 0.96, 6, 40);
  band(pen, 90, 90, 20, 20, 0, 180, metal);
  arc(90, 0, 180, "#071138", 10, 0.95, 0, 30);
  for (let i = 0; i < 60; i += 1) {
    const a = i * 3;
    arc(90, a, a + 2.1, C, 5, 0.81, 0, 30);
  }
  band(pen, 90, 1, 20, 0, 0, 360, ink);
  arc(90, 0, 360, C, 1.5, 0.97, 6, 20);
  arc(80, 0, 360, V, 3, 0.75, 8, 20);
  arc(71, 0, 360, C, 2, 0.91, 8, 20);
  ctx.globalCompositeOperation = "lighter";
  flare(0, 36, 101, 63, "#0575ff", 0.67);
  flare(0, 55, 119, 34, C, rich ? 0.44 : 0.29);
  for (let i = 0; i < 130; i += 1) {
    const a = rand() * 180;
    const p = pt(71, a, 20);
    const q = pt(77 + rand() * 28, a, -ORBIT_LIFT - 39);
    path([p, q], i % 3 ? C : V, 0.4 + rand(), 0.07 + 0.23 * rand());
    dot(p[0], p[1], rand() * 1.4, W, 0.71);
  }
  flare(0, 54, 163, 2, W, 0.75);
  flare(0, 54, 36, 6, C, 0.79);
  ctx.globalCompositeOperation = "source-over";
}

function paintSuspension(pen: Pen, rich: boolean) {
  const { ctx, arc, line, path, pt, flare, rand, dot, css } = pen;
  const lift = ORBIT_LIFT;
  const drop = ORBIT_DROP;
  const { thread, seat } = ORBIT_RADIUS;
  for (const [r, y, tone] of [
    [thread, 0, C],
    [seat, -lift, V],
  ] as const) {
    band(pen, r, r, y, drop - y, 0, 180, css(tone, 0.045));
    for (let j = 0; j < 48; j += 1) {
      const a = j * 7.5;
      path([pt(r, a, y), pt(r, a, drop)], tone, 1, j % 3 ? 0.13 : 0.38);
      if (j % 3 === 0) path([pt(r, a, y), pt(r, a, y + 7)], tone, 1.8, 0.67);
    }
    arc(r, 0, 360, tone, 1.1, 0.7, 5, y);
    arc(r, 0, 180, tone, 1, 0.44, 0, y + 6);
    for (let j = 0; j < 8; j += 1) {
      const a = j * 45;
      arc(r + 5, a + 1, a + 44, tone, 1.2, 0.47, 0, y);
      arc(r + 5, a + 1, a + 24, tone, 2.4, 0.78, 5, y);
    }
    for (let j = 0; j < 192; j += 1)
      line(r - 5, j % 4 ? r - 9 : r - 14, (j * 360) / 192, tone, 1.2, j % 4 ? 0.34 : 0.69, y);
  }
  ctx.globalCompositeOperation = "lighter";
  for (const side of [-1, 1]) {
    const tone = side < 0 ? C : V;
    flare(side * 163, -lift, 112, 3, tone, 0.49);
    flare(side * 163, -lift, 79, 46, tone, 0.13);
    flare(side * 128, 82, 99, 95, side < 0 ? "#0857ee" : "#6922f5", rich ? 0.42 : 0.25);
    if (rich) {
      for (let j = 0; j < 36; j += 1) {
        const a = side < 0 ? 132 + j : 12 + j;
        path([pt(thread, a, 3), pt(thread, a, drop)], tone, 1.25, 0.26);
      }
    }
  }
  for (let i = 0; i < (rich ? 1740 : 840); i += 1) {
    const [x, y] = pt(95 + rand() ** 2 * 89, rand() * 360, -lift * rand());
    dot(x, y, 0.25 + rand() * 0.95, i % 3 ? C : V, 0.1 + rand() * 0.47);
  }
  flare(0, -86, 211, 143, "#0665dd", 0.32);
  flare(0, 33, 245, 130, "#5028dd", 0.27);
}

const rel = (point: OrbitPoint): Vec => [point.x - ORBIT_CX, point.y - ORBIT_CY];

const SEVERITY_COLOR: Readonly<Record<OrbitSeverity, string>> = {
  failed: RO,
  attention: A,
  active: C,
  quiet: B,
};

function seatColor(seat: Pick<OrbitSeatMark, "state">): string {
  switch (seat.state) {
    case "failed":
      return RO;
    case "needs_you":
    case "paused":
      return A;
    case "done":
      return G;
    case "working":
    case "thinking":
      return C;
    default:
      return B;
  }
}

/* Crest extent around the dial centre in artboard units, bloom included. */
const CREST_BOUNDS = { left: -186, top: -184, right: 186, bottom: 142 } as const;

/** Device-pixel rectangle of the crest on a live surface; integral so cached layers blit 1:1. */
export interface OrbitCrestFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function orbitCrestFrame(pixelScale: number): OrbitCrestFrame {
  const x = Math.floor((ORBIT_CX + CREST_BOUNDS.left) * pixelScale);
  const y = Math.floor((ORBIT_CY + CREST_BOUNDS.top) * pixelScale);
  return {
    x,
    y,
    width: Math.ceil((ORBIT_CX + CREST_BOUNDS.right) * pixelScale) - x,
    height: Math.ceil((ORBIT_CY + CREST_BOUNDS.bottom) * pixelScale) - y,
  };
}

export type OrbitCrestLayer = "under" | "body" | "over";

export interface OrbitCrestLayerSpec {
  readonly layer: OrbitCrestLayer;
  /** How the layer meets the marks below it, matching the single-pass study. */
  readonly composite: GlobalCompositeOperation;
}

/** Emitted light under the glyph, the glyph itself, then its additive glints. */
export const ORBIT_CREST_LAYERS: ReadonlyArray<OrbitCrestLayerSpec> = [
  { layer: "under", composite: "lighter" },
  { layer: "body", composite: "source-over" },
  { layer: "over", composite: "lighter" },
];

/** Pre-rendered crest layers, blitted in order onto the live surface. */
export interface OrbitCrestImage {
  readonly frame: OrbitCrestFrame;
  readonly layers: ReadonlyArray<{
    readonly image: CanvasImageSource;
    readonly composite: GlobalCompositeOperation;
  }>;
}

/** One crest layer on an `orbitCrestFrame`-sized surface; repaint on severity, size, theme or tier. */
export function paintOrbitCrestLayer(
  ctx: CanvasRenderingContext2D,
  layer: OrbitCrestLayer,
  severity: OrbitSeverity,
  options: OrbitPaintOptions,
): void {
  begin(ctx, options.pixelScale, orbitCrestFrame(options.pixelScale));
  const pen = createPen(ctx, options);
  paintCrest(pen, severity, options.rich, layer);
  ctx.globalCompositeOperation = "source-over";
}

export interface OrbitFleetPaintOptions extends OrbitPaintOptions {
  readonly paneSlots?: Readonly<Record<string, OrbitPaneSlot>> | undefined;
  readonly density?: OrbitDensity | undefined;
}

export interface OrbitLivePaintOptions extends OrbitFleetPaintOptions {
  readonly selectedId: string | null;
  readonly trace: ReadonlySet<string>;
  readonly highlight?: OrbitHighlight | undefined;
  /** Unselected fleet at the current scale. Only its highlighted route changes on selection. */
  readonly fleet?: CanvasImageSource | undefined;
  /** Cached crest layers; the crest is painted inline when absent. */
  readonly crest?: OrbitCrestImage | undefined;
}

const WHITE = "#ffffff";

function paneSlotColor(slot: OrbitPaneSlot): string {
  if (slot === 1) return C;
  if (slot === 2) return V;
  return B;
}

function sectorOwnerColor(
  sector: Pick<OrbitSectorCavity, "severity" | "paneSlot" | "angle">,
): string {
  if (sector.paneSlot !== null) return paneSlotColor(sector.paneSlot);
  if (sector.severity !== "quiet") return SEVERITY_COLOR[sector.severity];
  const norm = ((sector.angle % 360) + 360) % 360;
  if (norm >= 120 && norm < 245) return C;
  if (norm >= 245 || norm < 35) return V;
  return B;
}

function curveOf(curve: OrbitCurve) {
  return [rel(curve.p0), rel(curve.p1), rel(curve.p2), rel(curve.p3)] as const;
}

/** Per-sector physical lip, dark recessed cavity and owner-tinted glass rim beneath live traces. */
function paintSectorCavities(
  pen: Pen,
  scene: OrbitScene,
  paneSlots: Readonly<Record<string, OrbitPaneSlot>>,
  density: OrbitDensity,
) {
  const sectors = computeSectorCavities(scene, paneSlots);
  if (sectors.length === 0) return;
  const { ctx, css, pt, path, arc, line } = pen;
  const drop = ORBIT_DROP;
  const crowded = density === "crowded";

  ctx.globalCompositeOperation = "source-over";
  for (const sector of sectors) {
    const ownerCol = sectorOwnerColor(sector);
    const mid = pt(232, sector.angle, drop + 4);
    const cavity = ctx.createRadialGradient(mid[0], mid[1], 14, mid[0], mid[1], 165);
    cavity.addColorStop(0, css("#030616", sector.empty ? 0.72 : 0.62));
    cavity.addColorStop(0.65, css("#060b24", sector.empty ? 0.54 : 0.44));
    cavity.addColorStop(1, css("#091130", 0.24));
    band(pen, 308, 148, drop + 3, 0, sector.start, sector.end, cavity);

    // Physical outer lip flange and vertical drop shadow framing each sector bay.
    const lipFill = css("#0a132c", crowded ? 0.66 : 0.8);
    band(pen, 336, 316, drop - 3, 0, sector.start, sector.end, lipFill);
    band(pen, 336, 336, drop - 3, 5, sector.start, sector.end, css("#030718", 0.85));

    // Bulkhead divider walls at each sector boundary so empty bays still read with physical depth.
    for (const edge of [sector.start, sector.end]) {
      path(
        [pt(336, edge, drop - 3), pt(336, edge, drop + 4), pt(156, edge, drop + 4)],
        "#020514",
        2.2,
        0.85,
      );
      line(164, 334, edge, ownerCol, crowded ? 0.65 : 0.9, sector.empty ? 0.28 : 0.36, drop + 1);
    }

    if (!crowded) {
      // Recessed interior bay ribs; clearly visible across empty sectors (e.g. 3 projects, 1 seat).
      arc(
        268,
        sector.start + 1.5,
        sector.end - 1.5,
        ownerCol,
        0.8,
        sector.empty ? 0.26 : 0.18,
        0,
        drop + 5,
      );
      arc(204, sector.start + 2, sector.end - 2, B, 0.75, sector.empty ? 0.24 : 0.16, 0, drop + 5);
      if (sector.empty) {
        const steps = Math.max(3, Math.min(9, Math.floor((sector.end - sector.start) / 14)));
        for (let i = 1; i < steps; i += 1) {
          const a = sector.start + ((sector.end - sector.start) * i) / steps;
          line(174, 304, a, B, 0.65, 0.16, drop + 5);
        }
      }
    }

    // Specular glass edges along the physical lip catching the owner's color.
    ctx.globalCompositeOperation = "lighter";
    arc(
      335,
      sector.start + 0.8,
      sector.end - 0.8,
      ownerCol,
      crowded ? 1.15 : 1.7,
      sector.empty ? 0.56 : 0.8,
      crowded ? 0 : 5,
      drop - 3,
    );
    arc(316, sector.start + 1.2, sector.end - 1.2, ownerCol, 1, 0.44, 0, drop - 1);
    if (!crowded) {
      const glintSpan = Math.min(18, (sector.end - sector.start) * 0.28);
      arc(335, sector.angle - glintSpan, sector.angle + glintSpan, W, 1.1, 0.42, 0, drop - 3);
    }
    ctx.globalCompositeOperation = "source-over";
  }
}

/**
 * Opens a narrow section of the outer rim in depth: a deep dark-violet recessed chamber,
 * five stepped mechanical shelves with radial ribs, and three offset glass planes catching
 * cyan light and the owner's color above the violet recess.
 */
function paintCutaway(pen: Pen, cutaway: OrbitCutawayWindow, density: OrbitDensity, rich: boolean) {
  const { ctx, css, pt, path, arc, line, flare } = pen;
  const { start, end, angle: mid } = cutaway;
  const drop = ORBIT_DROP;
  const isSeat = cutaway.depth === "seat";
  const ownerCol = sectorOwnerColor(cutaway);
  const crowded = density === "crowded";

  // 1. Carve the deep violet recess chamber over the outer rim (source-over masks static bezel).
  ctx.globalCompositeOperation = "source-over";
  const pitCenter = pt(274, mid, drop + 16);
  const recess = ctx.createRadialGradient(
    pitCenter[0],
    pitCenter[1],
    12,
    pitCenter[0],
    pitCenter[1],
    195,
  );
  recess.addColorStop(0, css("#160a38", 0.98));
  recess.addColorStop(0.55, css("#07061e", 0.97));
  recess.addColorStop(1, css("#020312", 0.96));
  band(pen, 360, 162, drop + 18, 0, start, end, recess);
  band(pen, 360, 360, drop - 5, 23, start, end, css("#04061a", 0.94));
  arc(360, start, end, "#494d8c", 1.3, 0.78, 0, drop + 18);
  arc(162, start, end, V, 1.25, 0.64, 5, drop + 18);

  // 2. Five stepped dark metallic terraces descending into the violet recess with radial ribs.
  const ribStep = crowded ? 6 : 3.5;
  for (let tier = 0; tier < 5; tier += 1) {
    const outerR = 352 - tier * 24;
    const innerR = outerR - 18;
    const tierY = drop + 3 + tier * 4.2;
    const shade = ctx.createRadialGradient(
      pitCenter[0],
      pitCenter[1],
      18,
      pitCenter[0],
      pitCenter[1],
      170,
    );
    shade.addColorStop(0, css(tier < 3 ? "#22144d" : "#121a3d", 0.94));
    shade.addColorStop(1, css("#06081d", 0.94));
    band(pen, outerR, innerR, tierY, 0, start + 0.4, end - 0.4, shade);
    arc(
      outerR - 2,
      start + 0.6,
      end - 0.6,
      tier < 3 ? V : C,
      tier === 0 ? 1.6 : 1.15,
      isSeat ? 0.9 : 0.72,
      tier < 2 ? 6 : 3,
      tierY,
    );
    for (let t = start + 2; t < end - 1.5; t += ribStep) {
      line(outerR - 3, innerR + 2, t, tier % 2 === 0 ? V : B, 0.9, isSeat ? 0.62 : 0.44, tierY);
    }
  }

  // 3. Machined cutaway bulkhead cross-section walls at the two angular ends.
  for (const edge of [start, end]) {
    ctx.beginPath();
    for (const vertex of [
      pt(358, edge, drop - 5),
      pt(358, edge, drop + 18),
      pt(166, edge, drop + 18),
      pt(166, edge, drop + 5),
    ]) {
      ctx.lineTo(vertex[0], vertex[1]);
    }
    ctx.closePath();
    ctx.fillStyle = css("#0a0c26", 0.94);
    ctx.fill();
    path(
      [pt(358, edge, drop - 5), pt(358, edge, drop + 18), pt(204, edge, drop + 20)],
      V,
      isSeat ? 2 : 1.5,
      0.94,
      8,
    );
    path([pt(356, edge, drop - 5), pt(356, edge, drop + 16)], C, 1, 0.72, 4);
  }

  // 4. Deep luminous violet pool rising from the recessed interior.
  ctx.globalCompositeOperation = "lighter";
  const glowPos = pt(284, mid, drop + 12);
  flare(glowPos[0], glowPos[1], 144, 78, "#6f2aff", (isSeat ? 0.32 : 0.24) * (rich ? 1.18 : 1));
  flare(glowPos[0], glowPos[1], 76, 40, V, isSeat ? 0.18 : 0.15);
  flare(glowPos[0], glowPos[1], 48, 24, ownerCol, isSeat ? 0.13 : 0.09);

  // 5. Three offset translucent glass planes catching cyan light above the violet recess.
  const planes = [
    { radius: 248, topY: drop - 6, height: 22, edge: V, alpha: 0.22 },
    { radius: 280, topY: drop - 16, height: 24, edge: C, alpha: 0.26 },
    { radius: 312, topY: drop - 26, height: 26, edge: C, alpha: 0.3 },
  ] as const;
  ctx.globalCompositeOperation = "source-over";
  const shaftStep = crowded ? 8 : 4.5;
  for (const [index, plane] of planes.entries()) {
    const faceMid = pt(plane.radius, mid, plane.topY + plane.height * 0.45);
    const glass = ctx.createRadialGradient(
      faceMid[0],
      faceMid[1] - 12,
      6,
      faceMid[0],
      faceMid[1] + 10,
      150,
    );
    glass.addColorStop(0, css(index === 0 ? V : C, plane.alpha * (isSeat ? 1.15 : 0.85)));
    glass.addColorStop(0.55, css(index === 2 ? ownerCol : "#4a6bff", plane.alpha * 0.55));
    glass.addColorStop(1, css("#3a1b8f", 0.06));
    band(pen, plane.radius, plane.radius, plane.topY, plane.height, start + 1.4, end - 1.4, glass);
    for (let t = start + 3; t < end - 2; t += shaftStep) {
      path(
        [pt(plane.radius, t, plane.topY + 1), pt(plane.radius, t, plane.topY + plane.height - 2)],
        index === 0 ? V : C,
        0.7,
        isSeat ? 0.26 : 0.16,
      );
    }
    arc(
      plane.radius,
      start + 1.1,
      end - 1.1,
      plane.edge,
      isSeat ? 1.65 : 1.35,
      isSeat ? 0.96 : 0.78,
      isSeat ? 6 : 4,
      plane.topY,
    );
    // Razor specular catchlight on the upper glass edge.
    arc(plane.radius, start + 3.5, end - 3.5, W, 0.95, isSeat ? 0.72 : 0.46, 0, plane.topY);
    if (index === 2) {
      arc(
        plane.radius + 3,
        start + 2,
        end - 2,
        ownerCol,
        1.4,
        isSeat ? 0.88 : 0.66,
        7,
        plane.topY + 2,
      );
    }
  }
  ctx.globalCompositeOperation = "source-over";
}

/** Crisp corner brackets on attention/failed marks so urgency reads at a glance. */
function paintCornerBracket(pen: Pen, center: Vec, half: number, color: string, width = 1.6) {
  const arm = half * 0.45;
  const [x, y] = center;
  const corners: ReadonlyArray<ReadonlyArray<Vec>> = [
    [
      [x - half, y - half + arm],
      [x - half, y - half],
      [x - half + arm, y - half],
    ],
    [
      [x + half - arm, y - half],
      [x + half, y - half],
      [x + half, y - half + arm],
    ],
    [
      [x + half, y + half - arm],
      [x + half, y + half],
      [x + half - arm, y + half],
    ],
    [
      [x - half + arm, y + half],
      [x - half, y + half],
      [x - half, y + half - arm],
    ],
  ];
  for (const corner of corners) pen.path(corner, color, width, 0.92, 5);
}

/** Single bright white ownership chain (seat -> nested parent -> thread -> project -> right edge). */
function paintOwnershipFilament(pen: Pen, highlight: OrbitHighlight) {
  if (!highlight.resolved || highlight.filamentPoints.length < 2 || highlight.project === null) {
    return;
  }
  const { ctx, path, curve, dot, flare } = pen;
  const filamentRel = highlight.filamentPoints.map(rel);
  const projectRel = rel(highlight.project.point);
  const exitRel = filamentRel.at(-1)!;
  const ownerCol =
    highlight.paneSlot !== null
      ? paneSlotColor(highlight.paneSlot)
      : SEVERITY_COLOR[highlight.project.severity];

  ctx.globalCompositeOperation = "lighter";
  if (highlight.kind === "seat" && highlight.seat !== null && highlight.thread !== null) {
    const { seat, parentSeats, thread } = highlight;
    const threadRel = rel(thread.point);
    const drawChain = (color: string, width: number, alpha: number, glow: number) => {
      if (parentSeats.length > 0) {
        const hops: Vec[] = [rel(seat.point), ...parentSeats.map((parent) => rel(parent.point))];
        path(hops, color, width, alpha, glow);
        const [p0, p1, p2, p3] = curveOf(parentSeats.at(-1)!.link);
        curve(p0, p1, p2, p3, color, width, alpha, glow);
      } else {
        const [p0, p1, p2, p3] = curveOf(seat.link);
        curve(p0, p1, p2, p3, color, width, alpha, glow);
      }
      path([threadRel, projectRel], color, width, alpha, glow);
      path(filamentRel, color, width, alpha, glow);
    };
    // Soft violet/owner bloom aura behind the single crisp white filament.
    drawChain(V, 6, 0.23, 10);
    drawChain(ownerCol, 3.8, 0.26, 6);
    ctx.globalCompositeOperation = "source-over";
    drawChain("#0a102c", 4.6, 0.68, 0);
    drawChain(WHITE, 2.1, 0.98, 4);

    // Bright right-edge terminal dock cap aligned with the inspector rail.
    flare(exitRel[0] - 4, exitRel[1], 24, 5, WHITE, 0.62);
    flare(exitRel[0] - 4, exitRel[1], 36, 12, ownerCol, 0.32);
    dot(exitRel[0] - 2, exitRel[1], 3.2, WHITE, 0.98);
  } else {
    // Non-seat resolved selections keep a quieter owner-colored link to the inspector edge.
    path(filamentRel, ownerCol, 3.2, 0.24, 8);
    path(filamentRel, ownerCol, 1.4, 0.78, 4);
    dot(exitRel[0] - 2, exitRel[1], 2.4, ownerCol, 0.86);
  }
  ctx.globalCompositeOperation = "source-over";
}

function drawFleet(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitLivePaintOptions,
  highlight: OrbitHighlight,
  density: OrbitDensity,
) {
  const pen = createPen(ctx, options);
  const { tilt, pt, path, arc, dot, flare, line, curve, node, stroke } = pen;
  const lift = ORBIT_LIFT;
  const drop = ORBIT_DROP;
  const { selectedId } = options;
  const paneSlots = options.paneSlots ?? {};
  const activeIds = highlight.exploredIds;
  const hasHighlight = activeIds.size > 0;
  const crowded = density === "crowded";
  const isSeatTrace = highlight.resolved && highlight.kind === "seat";

  if (!options.fleet) {
    paintSectorCavities(pen, scene, paneSlots, density);
  }

  ctx.globalCompositeOperation = "lighter";
  for (const project of scene.projects) {
    if (options.fleet && !activeIds.has(project.id)) continue;
    const col = SEVERITY_COLOR[project.severity];
    const hot = activeIds.has(project.id);
    const a = project.angle;
    const point = rel(project.point);
    const inSector = scene.seats.filter((seat) => seat.projectId === project.projectId);
    const span = Math.min(project.end - project.start - 4, Math.max(22, inSector.length * 12 + 10));
    const sgn = point[0] > 0 ? 1 : -1;
    if (hot && !isSeatTrace) {
      ctx.beginPath();
      ctx.ellipse(0, drop, 314, 314 * tilt, 0, (a - span / 2) * DEG, (a + span / 2) * DEG);
      ctx.ellipse(0, -lift, 143, 143 * tilt, 0, (a + span / 2) * DEG, (a - span / 2) * DEG, true);
      ctx.closePath();
      const gradient = ctx.createRadialGradient(point[0], point[1], 5, point[0], point[1], 250);
      gradient.addColorStop(0, options.palette.css(col, 0.21));
      gradient.addColorStop(1, options.palette.css(col, 0));
      ctx.fillStyle = gradient;
      ctx.fill();
      const ticks = crowded ? 28 : 72;
      for (let i = 0; i < ticks; i += 1)
        line(
          286 + (i % 5) * 3,
          311,
          a - span / 2 + (span * i) / ticks,
          col,
          1,
          i % 4 ? 0.18 : 0.5,
          drop,
        );
    }
    if (!crowded || hot || project.severity === "failed" || project.severity === "attention") {
      flare(point[0], point[1], 99, 75, col, hot ? 0.21 : 0.09);
    }
    arc(
      ORBIT_RADIUS.project,
      a - span / 2,
      a + span / 2,
      col,
      hot && !isSeatTrace ? 5 : 2,
      hasHighlight && !hot ? 0.45 : 0.8,
      hot && !isSeatTrace ? 14 : crowded ? 0 : 6,
      drop,
    );
    arc(326, a - span / 2, a + span / 2, col, 1, 0.8, 0, drop);
    if (project.label.shown) {
      path(
        project.label.leader.map(rel),
        col,
        1.25,
        hasHighlight && !hot ? 0.4 : 0.77,
        crowded && !hot ? 0 : 5,
      );
    } else {
      path([point, [sgn * 307, point[1]]], col, 1, 0.4, crowded && !hot ? 0 : 3);
    }
  }

  for (const thread of scene.threads) {
    if (options.fleet && !activeIds.has(thread.id)) continue;
    const project = scene.projects.find((mark) => mark.projectId === thread.projectId);
    if (project === undefined) continue;
    const col =
      thread.severity === "quiet"
        ? SEVERITY_COLOR[project.severity]
        : SEVERITY_COLOR[thread.severity];
    const hot = activeIds.has(thread.id);
    const mission = rel(thread.point);
    path(
      [rel(project.point), mission],
      col,
      hot ? 2.4 : 2,
      hasHighlight && !hot ? 0.35 : 0.94,
      crowded && !hot ? 0 : 8,
    );
    path([mission, rel(thread.ground)], col, 2, 0.66, crowded && !hot ? 0 : 6);
    arc(
      ORBIT_RADIUS.thread,
      thread.angle - 5,
      thread.angle + 5,
      col,
      3,
      0.96,
      crowded && !hot ? 0 : 12,
      drop,
    );
  }
  for (const aggregate of scene.threadAggregates) {
    if (options.fleet && !activeIds.has(aggregate.id)) continue;
    const project = scene.projects.find((mark) => mark.projectId === aggregate.projectId);
    if (project === undefined) continue;
    ctx.setLineDash([4, 5]);
    path(
      [rel(project.point), rel(aggregate.point)],
      SEVERITY_COLOR[aggregate.severity],
      1.4,
      0.7,
      4,
    );
    ctx.setLineDash([]);
  }

  for (const seat of scene.seats) {
    if (options.fleet && !activeIds.has(seat.id)) continue;
    const color = seatColor(seat);
    const active = seat.id === selectedId;
    const traced = activeIds.has(seat.id);
    const urgent = seat.state === "failed" || seat.state === "needs_you" || seat.state === "paused";
    const p = rel(seat.point);
    const dim = hasHighlight && !traced ? 0.55 : 1;
    const [l0, l1, l2, l3] = curveOf(seat.link);
    if (seat.state === "thinking") ctx.setLineDash([3, 4]);
    else if (seat.state === "idle" || seat.state === "stopped") ctx.setLineDash([1, 4]);
    curve(
      l0,
      l1,
      l2,
      l3,
      active || traced ? color : B,
      active ? 2.2 : traced ? 1.8 : 1.2,
      (active || traced ? 1 : 0.65) * dim,
      active || traced ? 9 : 0,
    );
    ctx.setLineDash([]);
    // Crowded mode trims decorative outer fiber strands on quiet seats first, preserving traced/urgent detail.
    const strandRange = crowded && !traced && !urgent ? [0] : [-2, -1, 0, 1, 2];
    for (const z of strandRange) {
      curve(
        pt(49, seat.angle + 26, -8 - lift),
        pt(93, seat.angle - 27 + z * 2, -lift),
        pt(115, seat.angle + 15 + z * 3, -lift),
        p,
        z ? V : color,
        z ? 0.7 : 1.55,
        (z ? 0.38 : active || traced ? 1 : 0.64) * dim,
        z ? 0 : crowded && !traced ? 0 : 6,
      );
    }
    const anchor = rel(seat.ground);
    path([p, anchor], color, 1.1, active ? 0.82 : 0.32, crowded && !traced ? 0 : 5);
    ctx.beginPath();
    ctx.ellipse(anchor[0], anchor[1], 7, 3.5, 0, 0, TAU);
    stroke(color, 1.4, active ? 0.92 : 0.52, crowded && !traced ? 0 : 4);
    dot(anchor[0], anchor[1], 2.6, color, 0.72);
    if (!crowded || traced || urgent) {
      flare(
        p[0],
        p[1] + lift * 0.76,
        7,
        lift * 1.12,
        color,
        active ? 0.26 : options.rich ? 0.2 : 0.15,
      );
    }
    if (active) {
      flare(p[0], p[1] - 25, 5, 110, color, 0.65);
      flare(p[0], p[1] - 66, 2, 89, color, 0.64);
    }
    flare(p[0], p[1], 22, 22, color, (active ? 0.55 : 0.28) * dim);
    ctx.globalCompositeOperation = "source-over";
    dot(p[0], p[1], 8.5, "#040a1c");
    if (seat.state === "failed") {
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(p[0], p[1], 7, 0, TAU);
      stroke(RO, 2, 1, 6);
      ctx.setLineDash([]);
      dot(p[0], p[1], 2.2, RO);
    } else {
      dot(p[0], p[1], 6.5, color, 0.3);
      dot(p[0], p[1], 4.6, color);
      dot(p[0], p[1], 2.3, W);
    }
    ctx.globalCompositeOperation = "lighter";
    if (active) {
      flare(p[0], p[1], 49, 2.3, W, 0.55);
      flare(p[0], p[1], 1.6, 41, W, 0.46);
      ctx.globalCompositeOperation = "source-over";
      dot(p[0], p[1], 8, "#040e1d");
      dot(p[0], p[1], 5, color);
      if (isSeatTrace) {
        ctx.beginPath();
        ctx.arc(p[0], p[1], 9.5, 0, TAU);
        stroke(WHITE, 1.8, 0.98, 6);
      }
      ctx.globalCompositeOperation = "lighter";
    }
    if (seat.state === "needs_you" || seat.state === "paused") {
      ctx.beginPath();
      for (let i = 0; i < 3; i += 1) {
        const angle = -Math.PI / 2 + (i * TAU) / 3;
        ctx.lineTo(p[0] + 12 * Math.cos(angle), p[1] + 12 * Math.sin(angle));
      }
      ctx.closePath();
      stroke(A, 1.6, 0.95, 6);
    }
    if (urgent && !active) {
      paintCornerBracket(pen, p, 14, seat.state === "failed" ? RO : A, 1.4);
    }
    if (active || color === A) {
      for (let s = 0; s < 4; s += 1) {
        ctx.beginPath();
        ctx.arc(p[0], p[1], 13, s * (Math.PI / 2) + 0.16, s * (Math.PI / 2) + 1.4);
        stroke(active && isSeatTrace ? WHITE : color, 2, 1, 7);
      }
    }
  }
  for (const pathMark of scene.paths) {
    if (options.fleet && !activeIds.has(pathMark.id)) continue;
    const target = rel(pathMark.point);
    ctx.setLineDash([2, 3]);
    for (const seatId of pathMark.visibleSeatIds) {
      const seat = scene.seats.find((mark) => mark.id === seatId);
      if (seat !== undefined) path([rel(seat.point), target], A, 1.2, 0.75, 4);
    }
    ctx.setLineDash([]);
  }

  // Paint the single continuous ownership filament beneath the node caps so shapes stay sharp.
  if (highlight.resolved && highlight.filamentPoints.length >= 2) {
    paintOwnershipFilament(pen, highlight);
  }

  ctx.globalCompositeOperation = "source-over";
  for (const thread of scene.threads) {
    if (options.fleet && !activeIds.has(thread.id)) continue;
    const project = scene.projects.find((mark) => mark.projectId === thread.projectId);
    const isTracedThread = isSeatTrace && highlight.thread?.id === thread.id;
    node(
      rel(thread.point),
      4,
      12,
      isTracedThread
        ? WHITE
        : SEVERITY_COLOR[
            thread.severity === "quiet" ? (project?.severity ?? "quiet") : thread.severity
          ],
      activeIds.has(thread.id),
    );
  }
  for (const aggregate of scene.threadAggregates) {
    if (options.fleet && !activeIds.has(aggregate.id)) continue;
    node(
      rel(aggregate.point),
      4,
      10,
      SEVERITY_COLOR[aggregate.severity],
      activeIds.has(aggregate.id),
    );
  }
  for (const pathMark of scene.paths) {
    if (options.fleet && !activeIds.has(pathMark.id)) continue;
    node(rel(pathMark.point), 4, 7, A, activeIds.has(pathMark.id));
  }
  for (const project of scene.projects) {
    if (options.fleet && !activeIds.has(project.id)) continue;
    const isTracedProject = isSeatTrace && highlight.project?.id === project.id;
    const paneSlot = highlight.project?.id === project.id ? highlight.paneSlot : null;
    const col = isTracedProject
      ? WHITE
      : paneSlot !== null
        ? paneSlotColor(paneSlot)
        : SEVERITY_COLOR[project.severity];
    node(rel(project.point), 6, 15, col, activeIds.has(project.id));
  }
  ctx.globalCompositeOperation = "lighter";
  for (const project of scene.projects) {
    if (!activeIds.has(project.id)) continue;
    const point = rel(project.point);
    const col =
      isSeatTrace && highlight.project?.id === project.id
        ? WHITE
        : SEVERITY_COLOR[project.severity];
    flare(point[0], point[1], 82, 3, col, 0.55);
    flare(point[0], point[1], 3, 57, col, 0.3);
  }
  ctx.globalCompositeOperation = "source-over";
}

const EMPTY_TRACE = new Set<string>();

export function paintOrbitFleet(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitFleetPaintOptions,
) {
  begin(ctx, options.pixelScale);
  const density = options.density ?? resolveOrbitDensity(scene);
  const emptyHighlight = resolveOrbitHighlight(scene, null, EMPTY_TRACE, {
    paneSlots: options.paneSlots,
  });
  drawFleet(
    ctx,
    scene,
    { ...options, selectedId: null, trace: EMPTY_TRACE },
    emptyHighlight,
    density,
  );
}

/** Data layer: sectors, cutaway recess, thread planes, seat emitters, filament and crest. */
export function paintOrbitLive(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitLivePaintOptions,
): void {
  begin(ctx, options.pixelScale);
  const density = options.density ?? resolveOrbitDensity(scene);
  const highlight =
    options.highlight ??
    resolveOrbitHighlight(scene, options.selectedId, options.trace, {
      paneSlots: options.paneSlots,
    });
  const hasHighlight = highlight.exploredIds.size > 0;
  if (highlight.cutaway !== null) {
    paintCutaway(createPen(ctx, options), highlight.cutaway, density, options.rich);
  }
  if (options.fleet) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Unrelated paths stay visible as fine etched lines when a project, thread or seat is active.
    ctx.globalAlpha = hasHighlight ? 0.52 : 1;
    ctx.drawImage(options.fleet, 0, 0);
    ctx.restore();
  }
  if (!options.fleet || hasHighlight) {
    drawFleet(ctx, scene, options, highlight, density);
  }
  const crest = options.crest;
  if (crest === undefined) {
    paintCrest(createPen(ctx, options), scene.severity, options.rich);
    return;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (const layer of crest.layers) {
    ctx.globalCompositeOperation = layer.composite;
    ctx.drawImage(layer.image, crest.frame.x, crest.frame.y);
  }
  ctx.globalCompositeOperation = "source-over";
}

function paintCrest(pen: Pen, severity: OrbitSeverity, rich: boolean, only?: OrbitCrestLayer) {
  const { ctx, flare } = pen;
  const signal = severity === "failed" ? RO : severity === "attention" ? A : C;
  const draws = (layer: OrbitCrestLayer) => only === undefined || only === layer;
  if (draws("under")) {
    ctx.globalCompositeOperation = "lighter";
    flare(0, -40, 118, 119, "#3225a5", rich ? 0.38 : 0.2);
    flare(0, -110, 108, 42, signal, rich ? 0.32 : 0.21);
    flare(0, 22, 122, 34, signal, rich ? 0.39 : 0.28);
    ctx.globalCompositeOperation = "source-over";
  }
  if (only === "under") return;
  ctx.translate(0, -ORBIT_LIFT);
  if (draws("body")) paintCrestBody(pen, signal);
  if (draws("over")) paintCrestGlints(pen);
}

/* The glyph's study voices: lilac mantle, pale crown, cyan cursor, and cyan/lilac arms. */
const CROWN = "#e4dcff";
const DOME = "#0a0a26";
const ARM_COLORS = [C, V, "#cdfbff", V, C] as const;

function glyphCellColor(cell: GlyphCell): string {
  switch (cell.kind) {
    case "crown":
      return CROWN;
    case "rim":
      return V;
    case "dome":
      return DOME;
    case "eye":
      return W;
    case "cursor":
      return C;
    case "arm":
      return ARM_COLORS[cell.arm ?? 0] ?? C;
  }
}

const GLYPH_GLOW: Readonly<Record<GlyphCell["kind"], number>> = {
  crown: 7,
  rim: 5,
  dome: 0,
  eye: 8,
  cursor: 9,
  arm: 4,
};

function roundedCell(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + size - r, y);
  ctx.quadraticCurveTo(x + size, y, x + size, y + r);
  ctx.lineTo(x + size, y + size - r);
  ctx.quadraticCurveTo(x + size, y + size, x + size - r, y + size);
  ctx.lineTo(x + r, y + size);
  ctx.quadraticCurveTo(x, y + size, x, y + size - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** Draws no random strokes, so a cached body layer and an inline crest paint alike. */
function paintCrestBody(pen: Pen, signal: string) {
  const { ctx, path, arc, dot, flare } = pen;
  for (let i = 0; i < 90; i += 1)
    arc(112, i * 4, i * 4 + 2.5, i % 5 ? B : C, i % 5 ? 3 : 8, i % 5 ? 0.6 : 1);
  flare(0, -9, 118, 110, "#090721", 1);
  for (let i = 0; i < 3; i += 1) arc(96 + i * 3, 4, 176, V, 1.2, 0.84, 6, i * 3);
  const { cx, cy, r } = CREST_DISC;
  dot(cx, cy + 4, r + 5, "#03031f");
  ctx.beginPath();
  ctx.arc(cx, cy + 3, r + 4, 0, TAU);
  pen.stroke(V, 1.4, 0.72, 6);
  dot(cx, cy, r + 3, "#0d1941");
  dot(cx, cy, r, "#040920");
  flare(cx - 31, cy - 48, 75, 64, "#1649b0", 0.6);
  flare(cx + 28, cy + 41, 84, 65, "#4324bc", 0.65);
  for (let i = 0; i < 8; i += 1) {
    ctx.beginPath();
    ctx.arc(cx, cy, r + 1, (i * TAU) / 8 + 0.04, ((i + 1) * TAU) / 8 - 0.04);
    pen.stroke(i % 2 ? V : signal, 2.1, 0.94, 7);
    ctx.beginPath();
    ctx.arc(cx, cy, r + 4, (i * TAU) / 8 + 0.044, (i * TAU) / 8 + 0.36);
    pen.stroke(i % 2 ? V : signal, 1, 0.84);
  }
  for (let i = 0; i < 96; i += 1) {
    const a = (i * TAU) / 96;
    const inner = r - (i % 4 ? 3 : 6);
    path(
      [
        [cx + inner * Math.cos(a), cy + inner * Math.sin(a)],
        [cx + (r - 1) * Math.cos(a), cy + (r - 1) * Math.sin(a)],
      ],
      i % 4 ? B : C,
      0.7,
      i % 4 ? 0.3 : 0.62,
    );
  }

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r - 7, 0, TAU);
  ctx.clip();
  // Projection lattice on the cell boundaries, so every pixel sits in a lit grid.
  for (let col = -1; col <= GLYPH_COLUMNS; col += 1) {
    const x = glyphCellCenter(col + 0.5, 0).x;
    path(
      [
        [x, cy - r],
        [x, cy + r],
      ],
      C,
      0.5,
      0.07,
    );
  }
  for (let row = -1; row <= GLYPH_ROWS; row += 1) {
    const y = glyphCellCenter(0, row + 0.5).y;
    path(
      [
        [cx - r, y],
        [cx + r, y],
      ],
      C,
      0.5,
      0.07,
    );
  }

  ctx.globalCompositeOperation = "lighter";
  for (const [armIndex, arm] of GLYPH_ARMS.entries()) {
    const color = ARM_COLORS[armIndex] ?? C;
    for (let index = 1; index < arm.length; index += 1) {
      const from = glyphCellCenter(arm[index - 1]!.col, arm[index - 1]!.row);
      const to = glyphCellCenter(arm[index]!.col, arm[index]!.row);
      path(
        [
          [from.x, from.y],
          [to.x, to.y],
        ],
        color,
        1.7 - index * 0.25,
        0.5 - index * 0.06,
        4,
      );
    }
  }
  for (const cell of HOBOTNICA_GLYPH) {
    const glow = GLYPH_GLOW[cell.kind];
    if (glow === 0) continue;
    const box = glyphCellBox(cell);
    flare(
      box.x + box.size / 2,
      box.y + box.size / 2,
      box.size,
      box.size,
      glyphCellColor(cell),
      0.18,
    );
  }
  ctx.globalCompositeOperation = "source-over";

  for (const cell of HOBOTNICA_GLYPH) paintGlyphCell(pen, cell);

  // The prompt reads as `> _` even where a cell is a few device pixels wide.
  ctx.globalCompositeOperation = "lighter";
  path(
    GLYPH_PROMPT.chevron.map(({ col, row }): Vec => {
      const { x, y } = glyphCellCenter(col, row);
      return [x, y];
    }),
    W,
    1.6,
    0.92,
    8,
  );
  const first = glyphCellBox(GLYPH_PROMPT.cursor[0]!);
  const last = glyphCellBox(GLYPH_PROMPT.cursor.at(-1)!);
  path(
    [
      [first.x, first.y + first.size + 1.8],
      [last.x + last.size, last.y + last.size + 1.8],
    ],
    C,
    1.6,
    0.95,
    9,
  );
  // Fine scanlines across the projection; static, never animated.
  for (let y = cy - r; y <= cy + r; y += 3) {
    path(
      [
        [cx - r, y],
        [cx + r, y],
      ],
      W,
      0.45,
      0.035,
    );
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.restore();
  dot(cx, cy - r + 3, 1.6, C, 0.9);
}

function paintGlyphCell(pen: Pen, cell: GlyphCell) {
  const { ctx, path, dot } = pen;
  const { x, y, size, radius } = glyphCellBox(cell);
  const color = glyphCellColor(cell);
  roundedCell(ctx, x, y, size, radius);
  if (cell.kind === "dome") {
    ctx.globalAlpha = 0.94;
    ctx.fillStyle = pen.css(color);
    ctx.fill();
    ctx.globalAlpha = 1;
    pen.stroke(V, 0.6, 0.24);
    dot(x + size / 2, y + size / 2, 0.8, C, 0.18);
    return;
  }
  const alpha = cell.kind === "arm" ? glyphArmAlpha(cell.segment ?? 0) : 1;
  ctx.globalAlpha = alpha;
  ctx.fillStyle = pen.css(color);
  ctx.shadowBlur = GLYPH_GLOW[cell.kind] * pen.glow;
  ctx.shadowColor = pen.css(color);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;
  // Emissive core, lit top bevel and shaded lower edge give each pixel a physical face.
  roundedCell(ctx, x + 2.2, y + 2.2, size - 4.4, Math.max(0.5, radius - 1.4));
  ctx.globalAlpha = 0.22 * alpha;
  ctx.fillStyle = pen.css(W);
  ctx.fill();
  ctx.globalAlpha = 1;
  path(
    [
      [x + radius, y + 0.7],
      [x + size - radius, y + 0.7],
    ],
    W,
    0.7,
    0.6 * alpha,
  );
  path(
    [
      [x + radius, y + size - 0.6],
      [x + size - radius, y + size - 0.6],
    ],
    "#05061a",
    0.9,
    0.45,
  );
  if (cell.kind === "arm") dot(x + size / 2, y + size * 0.72, 0.75, W, 0.55 * alpha);
}

/** Additive glints over the glyph: crown beacon, prompt glow and the projection's lens line. */
function paintCrestGlints(pen: Pen) {
  const { ctx, flare } = pen;
  ctx.globalCompositeOperation = "lighter";
  const chevron = glyphCellCenter(3.4, 3);
  const cursor = glyphCellCenter(7, 4);
  const crown = glyphCellCenter(5, 0);
  flare(0, CREST_DISC.cy - 8, 158, 5, C, 0.18);
  flare(-49, CREST_DISC.cy - 60, 35, 3, W, 0.75);
  flare(-49, CREST_DISC.cy - 60, 9, 10, C, 0.55);
  flare(53, CREST_DISC.cy + 60, 26, 3, V, 0.83);
  flare(chevron.x, chevron.y, 16, 20, W, 0.2);
  flare(cursor.x, cursor.y + 2, 24, 8, C, 0.38);
  flare(crown.x, crown.y - 6, 30, 10, CROWN, 0.32);
  flare(crown.x, crown.y - 18, 14, 36, V, 0.32);
  ctx.globalCompositeOperation = "source-over";
}

/** Backing store: at most 2 device px per CSS px and 4 million pixels per surface. */
export function resolveBackingScale(cssWidth: number, cssHeight: number, devicePixelRatio: number) {
  const area = Math.max(1, cssWidth * cssHeight);
  return Math.max(0.25, Math.min(devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / area)));
}

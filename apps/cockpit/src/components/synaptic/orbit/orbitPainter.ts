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
  type OrbitVariant,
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
  readonly variant: OrbitVariant;
  readonly palette: OrbitPalette;
  /** Backing-store pixels per artboard unit. */
  readonly pixelScale: number;
  /** Overdrive adds rim detail, reflections and stronger bloom. */
  readonly rich: boolean;
}

function createPen(ctx: CanvasRenderingContext2D, options: OrbitPaintOptions, seed: number) {
  const { palette, pixelScale } = options;
  const depth = options.variant === "holo";
  const tilt = ORBIT_TILT[options.variant];
  const glowScale = (options.rich ? 1.6 : 1) * pixelScale;
  let state = seed;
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
    ctx.beginPath();
    for (let index = 0; index < sides; index += 1) {
      ctx.lineTo(r * Math.sin((index * TAU) / sides), -r * Math.cos((index * TAU) / sides));
    }
    ctx.closePath();
    ctx.fillStyle = palette.css("#030c1a");
    ctx.fill();
    stroke(color, bright ? 2.5 : 1.5, 1, bright ? 12 : 4);
    dot(0, 0, r * 0.34, color);
    ctx.restore();
  };
  const label = (text: string, x: number, y: number, color: string, size = 10) => {
    ctx.font = `${size}px ui-monospace, monospace`;
    ctx.textAlign = "center";
    ctx.fillStyle = palette.css(color);
    ctx.fillText(text, x, y);
  };
  return {
    ctx,
    depth,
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
    label,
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

/** Static material: depth field, physical rim and ring assembly. Repaint on size, theme or tier change. */
export function paintOrbitShell(ctx: CanvasRenderingContext2D, options: OrbitPaintOptions): void {
  begin(ctx, options.pixelScale);
  const pen = createPen(ctx, options, 730127);
  const { depth, rand, pt, path, arc, dot, flare, line, label, curve } = pen;
  const lift = depth ? ORBIT_LIFT : 0;
  const drop = depth ? ORBIT_DROP : 0;
  const rich = options.rich;

  flare(-110, 0, 570, 420, "#133983", 0.5);
  flare(170, 25, 470, 355, "#350879", 0.43);
  ctx.globalCompositeOperation = "lighter";
  if (depth) {
    for (let i = -22; i <= 22; i += 1)
      path(
        [
          [i * 13, -220],
          [i * 87, 390],
        ],
        "#163785",
        1,
        0.33,
      );
    for (let i = 0; i < 32; i += 1) {
      const y = -220 + Math.pow(i / 31, 1.6) * 600;
      path(
        [
          [-500, y],
          [500, y],
        ],
        "#184285",
        1,
        0.26,
      );
    }
    flare(0, 88, 476, 320, "#25169e", 0.36);
    for (let i = 0; i < 52; i += 1) {
      const y = i / 52;
      const strip: Vec[] = [];
      for (let j = -131; j <= 131; j += 1) {
        const x = j * 4;
        const t = x / 500;
        const t2 = Math.abs(t);
        const height =
          Math.sin(t * 13 + y * 3) * 21 +
          Math.cos(t * 7 - y * 5) * 48 +
          Math.sin(t * 27 + y * 5) * 10;
        const z = 78 + y * 50 + height * Math.pow(t2, 1.6) - 90 * t2;
        strip.push([x, z]);
        if (i % 3 === 0 && j % 2 === 0)
          dot(x, z, 0.48 + rand() * 0.6, j < 0 ? C : V, 0.15 + t2 * 0.27);
      }
      path(strip, i % 2 ? V : C, 0.46, 0.095);
    }
    for (let i = 0; i < 88; i += 1) {
      const x = rand() * 1000 - 500;
      const y = 30 + rand() * 210;
      if (Math.abs(x) < 342) continue;
      const length = rand() ** 3 * 170 + 5;
      path(
        [
          [x, y],
          [x, y - length],
        ],
        i % 2 ? C : V,
        0.6,
        rand() * 0.46,
      );
      dot(x, y - length, rand() * 1.6, i % 2 ? C : V, 0.54);
    }
  } else {
    for (let x = -500; x <= 500; x += 25)
      path(
        [
          [x, -370],
          [x, 370],
        ],
        "#3973af",
        0.6,
        x % 100 ? 0.11 : 0.2,
      );
    for (let y = -375; y <= 375; y += 25)
      path(
        [
          [-500, y],
          [500, y],
        ],
        "#3973af",
        0.6,
        y % 100 ? 0.11 : 0.2,
      );
  }
  for (let i = 0; i < 2100; i += 1) {
    const x = rand() * 1000 - 500;
    const y = rand() * 740 - 370;
    dot(x, y, 0.18 + rand() ** 6 * 1.2, i % 3 ? B : V, rand() * 0.45);
  }
  if (depth) {
    ctx.save();
    ctx.translate(0, drop);
    for (let j = 0; j < 18; j += 1) arc(345, 0, 180, j % 5 ? V : B, 1.3, 0.12, 0, 1.3 * j);
    const ribs = rich ? 480 : 320;
    for (let j = 0; j < ribs; j += 1) {
      const a = 180 * rand();
      const h = rand() * 20;
      path([pt(345, a, 1), pt(345, a, h)], j % 5 ? B : V, rand() * 1.9, rand() * 0.55);
    }
    arc(345, 0, 180, V, 1.4, 0.7, 10, 23);
    arc(345, 32, 148, C, 2.4, 0.68, 16, 18);
    for (let j = 0; j < 12; j += 1) {
      const a = j * 30;
      arc(381, a + 2, a + 13, B, 2, 0.55, 4);
      arc(388, a + 1, a + 6, V, 5, 0.55, 8);
    }
  }
  for (const s of [-1, 1]) {
    flare(s * 318, 0, 185, 3, "#277dff", 0.27);
    flare(s * 298, 100, 240, 120, s === 1 ? "#492eb2" : "#0066b8", 0.16);
    flare(s * 154, 235, 205, 65, "#0a52ba", 0.27);
  }
  for (let j = 0; j < 160; j += 1) {
    const a = 4 + rand() * 172;
    const d = rand() * 21;
    arc(
      325 + rand() * 11,
      a,
      a + 2 + rand() * 12,
      j % 5 ? B : C,
      0.4 + rand(),
      0.04 + rand() * 0.16,
      0,
      d,
    );
  }
  for (let j = 0; j < 9; j += 1)
    arc(320 + j * 4, 5, 175, j === 8 ? B : C, 0.8, j === 8 ? 0.4 : 0.085, 0, 9 + j * 1.4);
  for (let i = 0; i < 720; i += 1) {
    const a = i * 0.5;
    const major = i % 30 === 0;
    const mid = i % 10 === 0;
    line(
      345,
      major ? 363 : mid ? 355 : 349,
      a,
      B,
      major ? 1.5 : 0.9,
      major ? 0.86 : mid ? 0.65 : 0.36,
    );
    if (major && i % 60 === 0 && !depth) {
      const [x, y] = pt(384, a, 3);
      label(`${String(i / 2).padStart(3, "0")}°`, x, y, "#6583ad", 11);
    }
  }
  for (let i = 0; i < 48; i += 1) line(88, 339, i * 7.5, "#4379ce", 0.8, i % 6 ? 0.13 : 0.43);
  for (const r of [
    87, 102, 107, 127, 168, 172, 194, 220, 235, 241, 277, 291, 308, 326, 337, 341, 368,
  ]) {
    arc(r, 0, 360, r % 2 ? B : C, r === 241 || r === 341 ? 1.5 : 0.9, r === 241 ? 0.43 : 0.24);
  }
  for (let j = 0; j < 4; j += 1) {
    const a = j * 90;
    arc(334, a + 2, a + 88, V, 5, 0.28);
    arc(334, a + 4, a + 32, V, 2, 0.95, 6);
    arc(316, a + 2, a + 38, B, 2, 0.62);
    arc(316, a + 41, a + 88, B, 0.7, 0.64);
    arc(294, a + 18, a + 56, V, 1.2, 0.6, 4);
    arc(215, a + 2, a + 67, C, 1, 0.31);
    for (let i = 0; i < 36; i += 1) {
      arc(
        302,
        a + 2 + i * 2.35,
        a + 3.9 + i * 2.35,
        i < 12 ? V : B,
        i % 8 ? 5 : 9,
        0.18 + rand() * 0.32,
      );
    }
  }
  for (let j = 0; j < 120; j += 1) {
    const a = rand() * 360;
    const r = 125 + rand() * 199;
    arc(r, a, a + rand() * 16, j % 3 ? B : V, 0.7, rand() * 0.39);
  }
  if (depth) {
    ctx.restore();
    for (let j = 0; j < 240; j += 1) {
      const a = j * 1.5;
      if (j % 3 === 0)
        path(
          [pt(ORBIT_RADIUS.thread, a, 0), pt(ORBIT_RADIUS.thread, a, drop)],
          C,
          0.9,
          j % 6 ? 0.1 : 0.28,
        );
      if (j % 6 === 0)
        path([pt(ORBIT_RADIUS.seat, a, -lift), pt(ORBIT_RADIUS.seat, a, drop)], B, 1, 0.22);
    }
    arc(ORBIT_RADIUS.thread, 0, 360, C, 1, 0.65, 8);
    for (let j = 0; j < 8; j += 1) {
      arc(242, j * 45 + 2, j * 45 + 24, C, 2, 0.62, 6);
      arc(ORBIT_RADIUS.seat, j * 45 + 1, j * 45 + 43, V, 1.25, 0.65, 5, -lift);
      arc(174, j * 45 + 1, j * 45 + 43, V, 0.8, 0.5, 0, -lift + 4);
    }
    for (let j = 0; j < 192; j += 1) {
      const a = (j * 360) / 192;
      line(175, j % 4 ? 179 : 184, a, V, 1.4, j % 4 ? 0.39 : 0.8, -lift);
    }
    for (let i = 0; i < 1150; i += 1) {
      const a = 360 * rand();
      const [x, y] = pt(95 + rand() ** 2 * 80, a, -lift * rand());
      dot(x, y, 0.25 + rand() * 0.95, i % 3 ? C : V, 0.06 + rand() * 0.39);
    }
    flare(0, -60, 211, 143, "#0665dd", 0.38);
    flare(0, 52, 260, 120, "#5923d6", 0.33);
  }
  for (let j = 0; j < 360; j += 1)
    line(226, j % 5 ? 230 : 235, j, C, j % 5 ? 0.8 : 1.5, j % 5 ? 0.28 : 0.65);
  for (let j = 0; j < 4; j += 1) {
    const a = j * 90;
    line(72, 440, a, C, 1, 0.4);
    for (const s of [1, -1]) {
      path([pt(343, a + s * 2.4), pt(329, a + s * 1.5), pt(329, a + s * 4)], C, 2, 0.9, 4);
    }
  }
  for (let i = 0; i < 1800; i += 1) {
    const [x, y] = pt(309 + rand() ** 3 * 40, rand() * 360, rand() * 9);
    dot(x, y, rand() * 0.95, i % 2 ? V : B, rand() * 0.65);
  }
  if (!depth) {
    for (const s of [-1, 1]) {
      for (let j = 0; j < 125; j += 1) {
        const a = rand();
        const y = 223 + rand() * 20;
        curve(
          [s * 460, -2 - j * 0.3],
          [s * 205, -45 * a],
          [s * 220, y + a * 86],
          [s * 25, 243 + rand() * 26],
          j % 2 ? B : V,
          0.63,
          0.025 + rand() * 0.035,
        );
      }
    }
  }
  ctx.globalCompositeOperation = "source-over";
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

/* The live layer draws no random strokes before its crest, so a crest layer seeded alike matches. */
const CREST_SEED = 194023;

/* Crest extent around the dial centre in artboard units, bloom included, for both variants. */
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

const CREST_LAYERS: ReadonlyArray<OrbitCrestLayerSpec> = [
  { layer: "under", composite: "lighter" },
  { layer: "body", composite: "source-over" },
  { layer: "over", composite: "lighter" },
];

/** The flat dial has no additive halo, so only its body layer carries pixels. */
export function orbitCrestLayers(variant: OrbitVariant): ReadonlyArray<OrbitCrestLayerSpec> {
  return variant === "holo" ? CREST_LAYERS : CREST_LAYERS.filter((spec) => spec.layer === "body");
}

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
  const pen = createPen(ctx, options, CREST_SEED);
  paintCrest(pen, severity, options.rich, pen.depth ? ORBIT_LIFT : 0, pen.rand, layer);
  ctx.globalCompositeOperation = "source-over";
}

export interface OrbitLivePaintOptions extends OrbitPaintOptions {
  readonly selectedId: string | null;
  readonly trace: ReadonlySet<string>;
  /** Unselected fleet at the current scale. Only its highlighted route changes on selection. */
  readonly fleet?: CanvasImageSource | undefined;
  /** Cached crest layers; the crest is painted inline when absent. */
  readonly crest?: OrbitCrestImage | undefined;
}

function curveOf(curve: OrbitCurve) {
  return [rel(curve.p0), rel(curve.p1), rel(curve.p2), rel(curve.p3)] as const;
}

function drawFleet(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitLivePaintOptions,
) {
  const pen = createPen(ctx, options, CREST_SEED);
  const { depth, tilt, pt, path, arc, dot, flare, line, curve, node, stroke } = pen;
  const lift = depth ? ORBIT_LIFT : 0;
  const drop = depth ? ORBIT_DROP : 0;
  const { trace, selectedId } = options;
  const hasTrace = trace.size > 0;

  ctx.globalCompositeOperation = "lighter";
  for (const project of scene.projects) {
    if (options.fleet && !trace.has(project.id)) continue;
    const col = SEVERITY_COLOR[project.severity];
    const hot = trace.has(project.id);
    const a = project.angle;
    const point = rel(project.point);
    const inSector = scene.seats.filter((seat) => seat.projectId === project.projectId);
    const span = Math.min(project.end - project.start - 4, Math.max(22, inSector.length * 12 + 10));
    const sgn = point[0] > 0 ? 1 : -1;
    if (hot) {
      ctx.beginPath();
      ctx.ellipse(0, drop, 314, 314 * tilt, 0, (a - span / 2) * DEG, (a + span / 2) * DEG);
      ctx.ellipse(0, -lift, 143, 143 * tilt, 0, (a + span / 2) * DEG, (a - span / 2) * DEG, true);
      ctx.closePath();
      const gradient = ctx.createRadialGradient(point[0], point[1], 5, point[0], point[1], 250);
      gradient.addColorStop(0, options.palette.css(col, 0.21));
      gradient.addColorStop(1, options.palette.css(col, 0));
      ctx.fillStyle = gradient;
      ctx.fill();
      for (let i = 0; i < 72; i += 1)
        line(
          286 + (i % 5) * 3,
          311,
          a - span / 2 + (span * i) / 72,
          col,
          1,
          i % 4 ? 0.18 : 0.5,
          drop,
        );
    }
    flare(point[0], point[1], 99, 75, col, hot ? 0.21 : 0.09);
    arc(
      ORBIT_RADIUS.project,
      a - span / 2,
      a + span / 2,
      col,
      hot ? 5 : 2,
      hasTrace && !hot ? 0.45 : 0.8,
      hot ? 14 : 6,
      drop,
    );
    arc(326, a - span / 2, a + span / 2, col, 1, 0.8, 0, drop);
    if (project.label.shown) {
      path(project.label.leader.map(rel), col, 1.25, hasTrace && !hot ? 0.4 : 0.77, 5);
    } else {
      path([point, [sgn * 307, point[1]]], col, 1, 0.4, 3);
    }
  }

  for (const thread of scene.threads) {
    if (options.fleet && !trace.has(thread.id)) continue;
    const project = scene.projects.find((mark) => mark.projectId === thread.projectId);
    if (project === undefined) continue;
    const col = SEVERITY_COLOR[project.severity];
    const hot = trace.has(thread.id);
    const mission = rel(thread.point);
    path([rel(project.point), mission], col, 2, hasTrace && !hot ? 0.35 : 0.93, 8);
    if (depth) {
      const ground = rel(thread.ground);
      path([mission, ground], col, 2, 0.66, 6);
      arc(ORBIT_RADIUS.thread, thread.angle - 5, thread.angle + 5, col, 3, 0.96, 12, drop);
    }
  }
  for (const aggregate of scene.threadAggregates) {
    if (options.fleet && !trace.has(aggregate.id)) continue;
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
    if (options.fleet && !trace.has(seat.id)) continue;
    const color = seatColor(seat);
    const active = seat.id === selectedId;
    const traced = trace.has(seat.id);
    const p = rel(seat.point);
    const dim = hasTrace && !traced ? 0.55 : 1;
    const [l0, l1, l2, l3] = curveOf(seat.link);
    if (seat.state === "thinking") ctx.setLineDash([3, 4]);
    else if (seat.state === "idle" || seat.state === "stopped") ctx.setLineDash([1, 4]);
    curve(
      l0,
      l1,
      l2,
      l3,
      active ? color : B,
      active ? 2 : 1.2,
      (active ? 1 : 0.65) * dim,
      active ? 9 : 0,
    );
    ctx.setLineDash([]);
    for (let z = -2; z <= 2; z += 1) {
      curve(
        pt(49, seat.angle + 26, -8 - lift),
        pt(93, seat.angle - 27 + z * 2, -lift),
        pt(115, seat.angle + 15 + z * 3, -lift),
        p,
        z ? V : color,
        z ? 0.7 : 1.55,
        (z ? 0.38 : active ? 1 : 0.64) * dim,
        z ? 0 : 6,
      );
    }
    if (depth) {
      const anchor = rel(seat.ground);
      path([p, anchor], color, 1.1, active ? 0.82 : 0.32, 5);
      ctx.beginPath();
      ctx.ellipse(anchor[0], anchor[1], 7, 3.5, 0, 0, TAU);
      stroke(color, 1.4, active ? 0.92 : 0.52, 4);
      dot(anchor[0], anchor[1], 2.6, color, 0.72);
      flare(
        p[0],
        p[1] + lift * 0.76,
        7,
        lift * 1.12,
        color,
        active ? 0.26 : options.rich ? 0.2 : 0.15,
      );
      if (active) {
        flare(p[0], p[1] - 25, 5, 110, color, 0.65);
        flare(p[0], p[1] - 66, 2, 89, color, 0.64);
      }
    }
    flare(p[0], p[1], 22, 22, color, (active ? 0.55 : 0.28) * dim);
    if (seat.state === "failed") {
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(p[0], p[1], 7, 0, TAU);
      stroke(RO, 2, 1, 6);
      ctx.setLineDash([]);
      dot(p[0], p[1], 2.2, RO);
    } else {
      dot(p[0], p[1], 7, "#11253a");
      dot(p[0], p[1], 4.3, color);
      dot(p[0], p[1], 2.3, W);
    }
    if (active) {
      flare(p[0], p[1], 49, 2.3, W, 0.55);
      flare(p[0], p[1], 1.6, 41, W, 0.46);
      ctx.globalCompositeOperation = "source-over";
      dot(p[0], p[1], 8, "#040e1d");
      dot(p[0], p[1], 5, color);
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
    if (active || color === A) {
      for (let s = 0; s < 4; s += 1) {
        ctx.beginPath();
        ctx.arc(p[0], p[1], 13, s * (Math.PI / 2) + 0.16, s * (Math.PI / 2) + 1.4);
        stroke(color, 2, 1, 7);
      }
    }
  }
  for (const pathMark of scene.paths) {
    if (options.fleet && !trace.has(pathMark.id)) continue;
    const target = rel(pathMark.point);
    ctx.setLineDash([2, 3]);
    for (const seatId of pathMark.visibleSeatIds) {
      const seat = scene.seats.find((mark) => mark.id === seatId);
      if (seat !== undefined) path([rel(seat.point), target], A, 1.2, 0.75, 4);
    }
    ctx.setLineDash([]);
  }

  ctx.globalCompositeOperation = "source-over";
  for (const thread of scene.threads) {
    if (options.fleet && !trace.has(thread.id)) continue;
    const project = scene.projects.find((mark) => mark.projectId === thread.projectId);
    node(
      rel(thread.point),
      4,
      12,
      SEVERITY_COLOR[
        thread.severity === "quiet" ? (project?.severity ?? "quiet") : thread.severity
      ],
      trace.has(thread.id),
    );
  }
  for (const aggregate of scene.threadAggregates) {
    if (options.fleet && !trace.has(aggregate.id)) continue;
    node(rel(aggregate.point), 4, 10, SEVERITY_COLOR[aggregate.severity], trace.has(aggregate.id));
  }
  for (const pathMark of scene.paths) {
    if (options.fleet && !trace.has(pathMark.id)) continue;
    node(rel(pathMark.point), 4, 7, A, trace.has(pathMark.id));
  }
  for (const project of scene.projects) {
    if (options.fleet && !trace.has(project.id)) continue;
    node(rel(project.point), 6, 15, SEVERITY_COLOR[project.severity], trace.has(project.id));
  }
  ctx.globalCompositeOperation = "lighter";
  for (const project of scene.projects) {
    if (!trace.has(project.id)) continue;
    const point = rel(project.point);
    const col = SEVERITY_COLOR[project.severity];
    flare(point[0], point[1], 82, 3, col, 0.55);
    flare(point[0], point[1], 3, 57, col, 0.3);
  }
  ctx.globalCompositeOperation = "source-over";
}

const EMPTY_TRACE = new Set<string>();

export function paintOrbitFleet(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitPaintOptions,
) {
  begin(ctx, options.pixelScale);
  drawFleet(ctx, scene, { ...options, selectedId: null, trace: EMPTY_TRACE });
}

/** Data layer: sectors, thread planes, seat emitters and the cephalopod crest. */
export function paintOrbitLive(
  ctx: CanvasRenderingContext2D,
  scene: OrbitScene,
  options: OrbitLivePaintOptions,
): void {
  begin(ctx, options.pixelScale);
  if (options.fleet) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = options.trace.size > 0 ? 0.58 : 1;
    ctx.drawImage(options.fleet, 0, 0);
    ctx.restore();
  }
  if (!options.fleet || options.trace.size > 0) drawFleet(ctx, scene, options);
  const crest = options.crest;
  if (crest === undefined) {
    const pen = createPen(ctx, options, CREST_SEED);
    paintCrest(pen, scene.severity, options.rich, pen.depth ? ORBIT_LIFT : 0, pen.rand);
    return;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (const layer of crest.layers) {
    ctx.globalCompositeOperation = layer.composite;
    ctx.drawImage(layer.image, crest.frame.x, crest.frame.y);
  }
  ctx.globalCompositeOperation = "source-over";
}

function paintCrest(
  pen: Pen,
  severity: OrbitSeverity,
  rich: boolean,
  lift: number,
  rand: () => number,
  only?: OrbitCrestLayer,
) {
  const { ctx, depth, pt, path, arc, dot, flare } = pen;
  const signal = severity === "failed" ? RO : severity === "attention" ? A : C;
  const draws = (layer: OrbitCrestLayer) => only === undefined || only === layer;
  if (depth && draws("under")) {
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < 9; i += 1) arc(85 + i * 3, 0, 360, i % 3 ? B : C, 1, 0.27, 3, 48);
    for (let i = 0; i < 155; i += 1) {
      const angle = rand() * 360;
      const p = pt(89, angle, 46);
      const q = pt(50 + rand() * 24, angle, -lift);
      path([p, q], i % 3 ? V : C, rand() * 1.5, 0.06 + 0.18 * rand());
      dot(p[0], p[1], rand() * 1.4, C, 0.64);
    }
    flare(0, 63, 170, 60, "#4b52ff", rich ? 0.8 : 0.65);
    flare(0, 67, 142, 9, C, 0.6);
    ctx.globalCompositeOperation = "source-over";
  }
  if (only === "under") return;
  if (depth) ctx.translate(0, -lift);
  if (draws("body")) paintCrestBody(pen, signal, depth);
  if (depth && draws("over")) {
    ctx.globalCompositeOperation = "lighter";
    flare(0, -16, 158, 6, C, 0.25);
    flare(0, -8, 46, 18, C, 0.35);
    flare(0, -60, 19, 44, V, 0.4);
    ctx.globalCompositeOperation = "source-over";
  }
}

function paintCrestBody(pen: Pen, signal: string, depth: boolean) {
  const { ctx, path, arc, dot, flare, curve } = pen;
  for (let i = 0; i < 90; i += 1)
    arc(112, i * 4, i * 4 + 2.5, i % 5 ? B : C, i % 5 ? 3 : 8, i % 5 ? 0.6 : 1);
  flare(0, -9, 118, 110, "#090721", 1);
  for (let i = 0; i < 3; i += 1) arc(96 + i * 3, 4, 176, V, 1.2, 0.84, 6, i * 3);
  dot(0, -8, 76, "#040920");
  if (depth) {
    flare(0, -15, 77, 88, "#3243ac", 0.72);
    flare(-37, -44, 27, 23, "#1bedfb", 0.36);
  }
  flare(0, -14, 100, 98, "#4324bc", 0.65);
  for (let i = 0; i < 8; i += 1) {
    ctx.beginPath();
    ctx.arc(0, -8, 77, (i * TAU) / 8 + 0.04, ((i + 1) * TAU) / 8 - 0.04);
    pen.stroke(i % 2 ? V : signal, 1.6, 0.86, 7);
  }
  for (const side of [-1, 1]) {
    for (let j = 0; j < 4; j += 1) {
      const x = side * (10 + j * 7);
      const u = side * (18 + j * 18);
      const y = 54 - j * 9;
      curve([x, 2], [x, 25], [u, 21], [u, y], V, 4, 0.9, 7);
      curve([x, 2], [x, 25], [u, 21], [u, y], C, 1, 0.92, 3);
      dot(u, y, 2.8, C);
    }
  }
  const mantle = () => {
    ctx.beginPath();
    ctx.moveTo(-38, -16);
    ctx.lineTo(-34, -39);
    ctx.quadraticCurveTo(-28, -58, 0, -60);
    ctx.quadraticCurveTo(28, -58, 34, -39);
    ctx.lineTo(38, -16);
    ctx.lineTo(29, 4);
    ctx.lineTo(12, 13);
    ctx.lineTo(-12, 13);
    ctx.lineTo(-29, 4);
    ctx.closePath();
  };
  mantle();
  ctx.fillStyle = pen.css("#0f0e30");
  ctx.fill();
  ctx.strokeStyle = pen.css(V);
  ctx.lineWidth = 2.6;
  ctx.shadowBlur = 23 * pen.glow;
  ctx.shadowColor = pen.css(V);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.save();
  mantle();
  ctx.clip();
  for (let j = 0; j < 19; j += 1)
    curve(
      [-42, -8 - j * 2.4],
      [-12, -55 - j * 2],
      [12, -55 - j * 2],
      [42, -8 - j * 2.4],
      V,
      1.2,
      0.8,
    );
  for (let j = -5; j <= 5; j += 1)
    curve([j * 9, -24], [j * 7, -32], [j * 3, -51], [j * 2, -59], C, 0.7, 0.72);
  path(
    [
      [-38, -20],
      [0, -8],
      [38, -20],
    ],
    "#010411",
    14,
    1,
  );
  for (const s of [-1, 1])
    path(
      [
        [s * 31, -16],
        [s * 18, -10],
        [s * 7, -10],
      ],
      C,
      5,
      1,
      9,
    );
  ctx.restore();
  flare(0, -11, 116, 2, C, 0.52);
  flare(0, -59, 75, 2, V, 0.62);
}

/** Backing store: at most 2 device px per CSS px and 4 million pixels per surface. */
export function resolveBackingScale(cssWidth: number, cssHeight: number, devicePixelRatio: number) {
  const area = Math.max(1, cssWidth * cssHeight);
  return Math.max(0.25, Math.min(devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / area)));
}

import type { CanonicalProviderKey } from "../../../state/providerOptions.ts";
import type { NodeSeverity } from "./constellationScene.ts";

/* Color tokens, type, viewport breakpoint and backing-store scale shared by both render tiers. */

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

const MAX_BACKING_PIXELS = 4_500_000;
export const MONO_FONT = '"Hobotnica Mono", "JetBrains Mono", ui-monospace, monospace';
export const NARROW_VIEWPORT_MAX_WIDTH = 720;
export const NARROW_VIEWPORT_MEDIA_QUERY = `(max-width: ${NARROW_VIEWPORT_MAX_WIDTH}px)`;

/** Single source of truth for the <=720px viewport bottom-sheet breakpoint across CSS, Inspector port, and tether routing. */
export function isNarrowConstellationViewport(): boolean {
  const mql = globalThis.matchMedia?.(NARROW_VIEWPORT_MEDIA_QUERY);
  if (mql !== undefined && mql.matches) return true;
  return typeof globalThis.innerWidth === "number" && globalThis.innerWidth > 0
    ? globalThis.innerWidth <= NARROW_VIEWPORT_MAX_WIDTH
    : false;
}

export function subscribeNarrowConstellationViewport(onChange: () => void): () => void {
  const list = globalThis.matchMedia?.(NARROW_VIEWPORT_MEDIA_QUERY);
  list?.addEventListener("change", onChange);
  globalThis.addEventListener?.("resize", onChange);
  return () => {
    list?.removeEventListener("change", onChange);
    globalThis.removeEventListener?.("resize", onChange);
  };
}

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

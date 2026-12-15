import type { WireServerTheme } from "@hobotnica/contracts/cockpitWireTypes";

import {
  type HudIntensity,
  PERSISTENCE_KEYS,
  readPersistedUiPrefs,
  type StorageLike,
  resolveStorage,
} from "./localPersistence.ts";

/** Mirrored to `data-theme` on the document root; Nightrunner is the default palette. */
export type CockpitThemeName = WireServerTheme["active"];

const DEFAULT_COCKPIT_THEME: CockpitThemeName = "nightrunner";

const THEME_TOKEN_KEY_RE = /^--[a-z0-9-]+$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const RGBA_COLOR_RE =
  /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+|1\.0+))?\s*\)$/i;
const MAX_TOKEN_VALUE_LENGTH = 64;
const MAX_TOKEN_ENTRIES = 128;

const REQUIRED_CAELESTIA_THEME_TOKEN_KEYS = [
  "--surface-canvas",
  "--surface-panel",
  "--surface-rail",
  "--ink-primary",
  "--ink-secondary",
  "--accent-primary",
  "--accent-primary-foreground",
] as const;

function hasRequiredThemeTokens(tokens: Readonly<Record<string, string>>): boolean {
  return REQUIRED_CAELESTIA_THEME_TOKEN_KEYS.every((key) => Object.hasOwn(tokens, key));
}

export interface CachedCaelestiaTheme {
  readonly active: "caelestia";
  readonly schemeName?: string;
  readonly tokens: Readonly<Record<string, string>>;
  readonly htmlRenderTheme?: Readonly<Record<string, string>>;
}

const appliedRootThemeKeys = new Set<string>();

function resolveDocumentRoot(override?: HTMLElement | null): HTMLElement | null {
  if (override !== undefined) return override;
  return globalThis.document?.documentElement ?? null;
}

function isValidThemeTokenKey(key: string): boolean {
  return key.length <= 64 && THEME_TOKEN_KEY_RE.test(key);
}

function isValidThemeTokenValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TOKEN_VALUE_LENGTH) return false;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed) || /url\s*\(/i.test(trimmed)) return false;
  if (HEX_COLOR_RE.test(trimmed)) return true;
  const rgbaMatch = RGBA_COLOR_RE.exec(trimmed);
  if (rgbaMatch === null) return false;
  const r = Number(rgbaMatch[1]);
  const g = Number(rgbaMatch[2]);
  const b = Number(rgbaMatch[3]);
  if (r > 255 || g > 255 || b > 255) return false;
  if (rgbaMatch[4] !== undefined) {
    const a = Number(rgbaMatch[4]);
    if (!Number.isFinite(a) || a < 0 || a > 1) return false;
  }
  return true;
}

export function sanitizeThemeTokenMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Readonly<Record<string, unknown>>)) {
    if (count >= MAX_TOKEN_ENTRIES) break;
    if (!isValidThemeTokenKey(key) || !isValidThemeTokenValue(value)) continue;
    result[key] = value.trim();
    count += 1;
  }
  return result;
}

function applyRootThemeTokens(
  tokens: Readonly<Record<string, string>>,
  rootOverride?: HTMLElement | null,
): Record<string, string> {
  const sanitized = sanitizeThemeTokenMap(tokens);
  const root = resolveDocumentRoot(rootOverride);
  if (root === null) return sanitized;

  for (const existingKey of appliedRootThemeKeys) {
    if (!(existingKey in sanitized)) {
      root.style.removeProperty(existingKey);
      appliedRootThemeKeys.delete(existingKey);
    }
  }
  for (const [key, value] of Object.entries(sanitized)) {
    root.style.setProperty(key, value);
    appliedRootThemeKeys.add(key);
  }
  return sanitized;
}

let obsidianStylesheet: Promise<void> | null = null;
let overdriveStylesheet: Promise<void> | null = null;

/** Obsidian is a lazy stylesheet so the entry CSS only carries the Nightrunner default. */
export function loadObsidianStylesheet(): Promise<void> {
  obsidianStylesheet ??= import("../styles/theme-obsidian.css").then(
    () => undefined,
    () => {
      obsidianStylesheet = null;
    },
  );
  return obsidianStylesheet;
}

/** Overdrive HUD effects and GPU animations load lazily so Stealth/Tactical pay zero entry CSS. */
export function loadOverdriveStylesheet(): Promise<void> {
  overdriveStylesheet ??= import("../styles/hud-overdrive.css").then(
    () => undefined,
    () => {
      overdriveStylesheet = null;
    },
  );
  return overdriveStylesheet;
}

function applyRootThemeName(name: CockpitThemeName, rootOverride?: HTMLElement | null): void {
  const root = resolveDocumentRoot(rootOverride);
  if (root === null) return;
  if (name === "obsidian") void loadObsidianStylesheet();
  root.dataset.theme = name;
}

export function applyHudIntensity(
  intensity: HudIntensity,
  rootOverride?: HTMLElement | null,
): void {
  const root = resolveDocumentRoot(rootOverride);
  if (root !== null) {
    if (intensity === "overdrive") void loadOverdriveStylesheet();
    root.dataset.hud = intensity;
  }
}

export function clearRootThemeTokens(rootOverride?: HTMLElement | null): void {
  const root = resolveDocumentRoot(rootOverride);
  if (root !== null) {
    for (const key of appliedRootThemeKeys) {
      root.style.removeProperty(key);
    }
  }
  appliedRootThemeKeys.clear();
}

function readCachedThemeRecord(
  storageOverride?: StorageLike | null,
): Readonly<Record<string, unknown>> | null {
  const storage = resolveStorage(storageOverride);
  if (storage === null) return null;
  let parsed: unknown;
  try {
    const raw = storage.getItem(PERSISTENCE_KEYS.themeCache);
    if (raw === null || raw.length === 0) return null;
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Readonly<Record<string, unknown>>;
}

function parseCachedCaelestiaTheme(
  record: Readonly<Record<string, unknown>> | null,
): CachedCaelestiaTheme | null {
  if (record?.active !== "caelestia") return null;
  const tokens = sanitizeThemeTokenMap(record.tokens);
  if (!hasRequiredThemeTokens(tokens)) return null;
  const htmlRenderTheme = sanitizeThemeTokenMap(record.htmlRenderTheme);
  const schemeName =
    typeof record.schemeName === "string" && record.schemeName.trim().length > 0
      ? record.schemeName.trim().slice(0, 64)
      : undefined;
  return {
    active: "caelestia",
    ...(schemeName ? { schemeName } : {}),
    tokens,
    ...(Object.keys(htmlRenderTheme).length > 0 ? { htmlRenderTheme } : {}),
  };
}

function writeCachedThemeRecord(storage: StorageLike | null, payload: unknown): void {
  if (storage === null) return;
  try {
    storage.setItem(PERSISTENCE_KEYS.themeCache, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or security failures.
  }
}

function clearCachedTheme(storageOverride?: StorageLike | null): void {
  const storage = resolveStorage(storageOverride);
  if (storage === null) return;
  try {
    storage.removeItem(PERSISTENCE_KEYS.themeCache);
  } catch {
    // Storage access must not break theme reset.
  }
}

/** Applies `data-hud`, `data-theme`, and any cached Caelestia tokens before the first paint. */
export function applyCachedThemeBeforeMount(options?: {
  readonly storage?: StorageLike | null | undefined;
  readonly root?: HTMLElement | null | undefined;
}): CachedCaelestiaTheme | null {
  applyHudIntensity(readPersistedUiPrefs(options?.storage).hudIntensity, options?.root);
  const record = readCachedThemeRecord(options?.storage);
  const cached = parseCachedCaelestiaTheme(record);
  if (cached === null) {
    applyRootThemeName(
      record?.active === "obsidian" ? "obsidian" : DEFAULT_COCKPIT_THEME,
      options?.root,
    );
    return null;
  }
  applyRootThemeTokens(cached.tokens, options?.root);
  applyRootThemeName("caelestia", options?.root);
  return cached;
}

export function syncServerTheme(
  theme: WireServerTheme | null | undefined,
  options?: {
    readonly storage?: StorageLike | null | undefined;
    readonly root?: HTMLElement | null | undefined;
  },
): void {
  const storage = resolveStorage(options?.storage);
  if (theme?.active === "caelestia") {
    const sanitized = sanitizeThemeTokenMap(theme.tokens);
    if (hasRequiredThemeTokens(sanitized)) {
      const tokens = applyRootThemeTokens(sanitized, options?.root);
      const htmlRenderTheme = sanitizeThemeTokenMap(theme.htmlRenderTheme);
      const payload: CachedCaelestiaTheme = {
        active: "caelestia",
        ...(theme.schemeName ? { schemeName: theme.schemeName } : {}),
        tokens,
        ...(Object.keys(htmlRenderTheme).length > 0 ? { htmlRenderTheme } : {}),
      };
      writeCachedThemeRecord(storage, payload);
      applyRootThemeName("caelestia", options?.root);
      return;
    }
  }
  clearRootThemeTokens(options?.root);
  const active = theme?.active === "obsidian" ? "obsidian" : DEFAULT_COCKPIT_THEME;
  applyRootThemeName(active, options?.root);
  // Nightrunner is the stylesheet default, so only Obsidian needs a pre-mount cache entry.
  if (active === "obsidian") writeCachedThemeRecord(storage, { active });
  else clearCachedTheme(storage);
}

export function mergeHtmlRenderThemeVariables(
  baseVariables: Readonly<Record<string, string>>,
  theme: WireServerTheme | null | undefined,
): Readonly<Record<string, string>> {
  if (theme?.active !== "caelestia") return baseVariables;
  const overrides = sanitizeThemeTokenMap(theme.htmlRenderTheme);
  if (Object.keys(overrides).length === 0) return baseVariables;
  return {
    ...baseVariables,
    ...overrides,
  };
}

export function resetThemeSyncForTest(options?: {
  readonly storage?: StorageLike | null | undefined;
  readonly root?: HTMLElement | null | undefined;
}): void {
  obsidianStylesheet = null;
  overdriveStylesheet = null;
  clearRootThemeTokens(options?.root);
  clearCachedTheme(options?.storage);
  const root = resolveDocumentRoot(options?.root);
  if (root !== null) {
    delete root.dataset.theme;
    delete root.dataset.hud;
  }
}

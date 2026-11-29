import type { WireServerTheme } from "@hobotnica/contracts/cockpitWireTypes";

import { PERSISTENCE_KEYS, type StorageLike } from "./localPersistence.ts";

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

function resolveStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return globalThis.window?.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveDocumentRoot(override?: HTMLElement | null): HTMLElement | null {
  if (override !== undefined) return override;
  return globalThis.document?.documentElement ?? null;
}

export function isValidThemeTokenKey(key: string): boolean {
  return key.length <= 64 && THEME_TOKEN_KEY_RE.test(key);
}

export function isValidThemeTokenValue(value: unknown): value is string {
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

export function applyRootThemeTokens(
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

export function clearRootThemeTokens(rootOverride?: HTMLElement | null): void {
  const root = resolveDocumentRoot(rootOverride);
  if (root !== null) {
    for (const key of appliedRootThemeKeys) {
      root.style.removeProperty(key);
    }
  }
  appliedRootThemeKeys.clear();
}

export function readCachedCaelestiaTheme(
  storageOverride?: StorageLike | null,
): CachedCaelestiaTheme | null {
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
  const record = parsed as Readonly<Record<string, unknown>>;
  if (record.active !== "caelestia") return null;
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

export function clearCachedCaelestiaTheme(storageOverride?: StorageLike | null): void {
  const storage = resolveStorage(storageOverride);
  if (storage === null) return;
  try {
    storage.removeItem(PERSISTENCE_KEYS.themeCache);
  } catch {
    // Storage access must not break theme reset.
  }
}

export function applyCachedThemeBeforeMount(options?: {
  readonly storage?: StorageLike | null | undefined;
  readonly root?: HTMLElement | null | undefined;
}): CachedCaelestiaTheme | null {
  const cached = readCachedCaelestiaTheme(options?.storage);
  if (cached === null) return null;
  applyRootThemeTokens(cached.tokens, options?.root);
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
    if (!hasRequiredThemeTokens(sanitized)) {
      clearRootThemeTokens(options?.root);
      clearCachedCaelestiaTheme(storage);
      return;
    }
    const tokens = applyRootThemeTokens(sanitized, options?.root);
    const htmlRenderTheme = sanitizeThemeTokenMap(theme.htmlRenderTheme);
    if (storage !== null) {
      try {
        const payload: CachedCaelestiaTheme = {
          active: "caelestia",
          ...(theme.schemeName ? { schemeName: theme.schemeName } : {}),
          tokens,
          ...(Object.keys(htmlRenderTheme).length > 0 ? { htmlRenderTheme } : {}),
        };
        storage.setItem(PERSISTENCE_KEYS.themeCache, JSON.stringify(payload));
      } catch {
        // Ignore storage quota or security failures.
      }
    }
    return;
  }
  clearRootThemeTokens(options?.root);
  clearCachedCaelestiaTheme(storage);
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
  clearRootThemeTokens(options?.root);
  clearCachedCaelestiaTheme(options?.storage);
}

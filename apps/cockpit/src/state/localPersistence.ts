import type {
  WireChatAttachment,
  WireModelSelection,
  WireProviderInteractionMode,
  WireRuntimeMode,
  WireThreadEnvMode,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { NavTab } from "./shellReducer.ts";
import type { ScrollAnchor } from "./useFollowBottom.ts";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedNavigationState {
  readonly activeThreadId: string | null;
  readonly activeNavTab: NavTab;
}

export interface ComposerDraft {
  readonly text: string;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly modelSelection?: WireModelSelection | null;
  readonly interactionMode?: WireProviderInteractionMode;
  readonly runtimeMode?: WireRuntimeMode;
  readonly workspaceMode?: WireThreadEnvMode;
  readonly baseRef?: string | null;
  readonly ultrathink?: boolean;
  readonly updatedAtMs?: number;
}

export interface ThreadScrollPosition {
  readonly scrollTop: number;
  readonly followBottom: boolean;
  readonly anchor?: ScrollAnchor;
}

export type CockpitStreamWidth = "comfortable" | "wide" | "full";

export interface CockpitUiPrefs {
  readonly showRawDelegationTools: boolean;
  readonly streamWidth?: CockpitStreamWidth;
  readonly sidebarCollapsed?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly showClaudeVillePortraits?: boolean;
}

export interface PersistedUiPrefs {
  readonly showRawDelegationTools: boolean;
  readonly streamWidth: CockpitStreamWidth;
  readonly sidebarCollapsed: boolean;
  readonly settledShelfExpanded: boolean;
  readonly showClaudeVillePortraits: boolean;
}

export const DEFAULT_COCKPIT_UI_PREFS: CockpitUiPrefs = {
  showRawDelegationTools: false,
};

export const DEFAULT_PERSISTED_UI_PREFS: PersistedUiPrefs = {
  showRawDelegationTools: false,
  streamWidth: "comfortable",
  sidebarCollapsed: false,
  settledShelfExpanded: false,
  showClaudeVillePortraits: true,
};

export const PERSISTENCE_KEYS = {
  navigation: "hobotnica.cockpit.v1.navigation",
  drafts: "hobotnica.cockpit.v1.drafts",
  scrollPositions: "hobotnica.cockpit.v1.scroll",
  prefs: "hobotnica.cockpit.v1.prefs",
} as const;

const MAX_PERSISTED_THREADS = 100;

function resolveStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return globalThis.window?.localStorage ?? null;
  } catch {
    return null;
  }
}

function safeReadJson(storage: StorageLike | null, key: string): unknown {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(key);
    if (raw === null || raw.length === 0) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function safeWriteJson(storage: StorageLike | null, key: string, value: unknown): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function pruneMapSize<T>(map: Readonly<Record<string, T>>, maxEntries: number): Record<string, T> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) {
    return { ...map };
  }
  return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

function pruneDraftsLru(
  drafts: Readonly<Record<string, ComposerDraft>>,
  maxEntries: number,
): Record<string, ComposerDraft> {
  const entries = Object.entries(drafts);
  if (entries.length <= maxEntries) {
    return { ...drafts };
  }
  const ranked = entries
    .map(([threadId, draft], index) => ({
      threadId,
      draft,
      updatedAtMs:
        typeof draft.updatedAtMs === "number" && Number.isFinite(draft.updatedAtMs)
          ? draft.updatedAtMs
          : 0,
      index,
    }))
    .toSorted((left, right) => {
      if (left.updatedAtMs !== right.updatedAtMs) {
        return left.updatedAtMs - right.updatedAtMs;
      }
      return left.index - right.index;
    });
  const result: Record<string, ComposerDraft> = {};
  for (const entry of ranked.slice(ranked.length - maxEntries)) {
    result[entry.threadId] = entry.draft;
  }
  return result;
}

export function readPersistedNavigation(storage?: StorageLike | null): PersistedNavigationState {
  const parsed = safeReadJson(resolveStorage(storage), PERSISTENCE_KEYS.navigation);
  if (typeof parsed !== "object" || parsed === null) {
    return { activeThreadId: null, activeNavTab: "active" };
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  const activeThreadId =
    typeof record.activeThreadId === "string" && record.activeThreadId.length > 0
      ? record.activeThreadId
      : null;
  const activeNavTab: NavTab = record.activeNavTab === "settled" ? "settled" : "active";
  return { activeThreadId, activeNavTab };
}

export function writePersistedNavigation(
  navigation: PersistedNavigationState,
  storage?: StorageLike | null,
): boolean {
  return safeWriteJson(resolveStorage(storage), PERSISTENCE_KEYS.navigation, navigation);
}

function isValidDraft(value: unknown): value is ComposerDraft {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Readonly<Record<string, unknown>>;
  return typeof record.text === "string" && Array.isArray(record.attachments);
}

export function readPersistedDrafts(
  storage?: StorageLike | null,
): Readonly<Record<string, ComposerDraft>> {
  const parsed = safeReadJson(resolveStorage(storage), PERSISTENCE_KEYS.drafts);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const result: Record<string, ComposerDraft> = {};
  for (const [threadId, candidate] of Object.entries(parsed as Readonly<Record<string, unknown>>)) {
    if (isValidDraft(candidate)) {
      result[threadId] = candidate;
    }
  }
  return result;
}

export function writePersistedDrafts(
  drafts: Readonly<Record<string, ComposerDraft>>,
  storage?: StorageLike | null,
): boolean {
  return safeWriteJson(
    resolveStorage(storage),
    PERSISTENCE_KEYS.drafts,
    pruneDraftsLru(drafts, MAX_PERSISTED_THREADS),
  );
}

function readValidScrollAnchor(value: unknown): ScrollAnchor | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Readonly<Record<string, unknown>>;
  return typeof record.itemKey === "string" &&
    record.itemKey.length > 0 &&
    typeof record.offsetPx === "number" &&
    Number.isFinite(record.offsetPx)
    ? { itemKey: record.itemKey, offsetPx: record.offsetPx }
    : null;
}

function readValidScrollPosition(value: unknown): ThreadScrollPosition | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Readonly<Record<string, unknown>>;
  if (
    typeof record.scrollTop !== "number" ||
    !Number.isFinite(record.scrollTop) ||
    record.scrollTop < 0 ||
    typeof record.followBottom !== "boolean"
  ) {
    return null;
  }
  const anchor = readValidScrollAnchor(record.anchor);
  return anchor === null
    ? { scrollTop: record.scrollTop, followBottom: record.followBottom }
    : { scrollTop: record.scrollTop, followBottom: record.followBottom, anchor };
}

export function readPersistedScrollPositions(
  storage?: StorageLike | null,
): Readonly<Record<string, ThreadScrollPosition>> {
  const parsed = safeReadJson(resolveStorage(storage), PERSISTENCE_KEYS.scrollPositions);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const result: Record<string, ThreadScrollPosition> = {};
  for (const [threadId, candidate] of Object.entries(parsed as Readonly<Record<string, unknown>>)) {
    const position = readValidScrollPosition(candidate);
    if (position !== null) {
      result[threadId] = position;
    }
  }
  return result;
}

export function writePersistedScrollPositions(
  positions: Readonly<Record<string, ThreadScrollPosition>>,
  storage?: StorageLike | null,
): boolean {
  return safeWriteJson(
    resolveStorage(storage),
    PERSISTENCE_KEYS.scrollPositions,
    pruneMapSize(positions, MAX_PERSISTED_THREADS),
  );
}

function isValidStreamWidth(value: unknown): value is CockpitStreamWidth {
  return value === "comfortable" || value === "wide" || value === "full";
}

export function resolveCockpitUiPrefs(
  prefs: Partial<CockpitUiPrefs> | null | undefined,
): PersistedUiPrefs {
  return {
    showRawDelegationTools: prefs?.showRawDelegationTools === true,
    streamWidth: isValidStreamWidth(prefs?.streamWidth) ? prefs.streamWidth : "comfortable",
    sidebarCollapsed: prefs?.sidebarCollapsed === true,
    settledShelfExpanded: prefs?.settledShelfExpanded === true,
    showClaudeVillePortraits: prefs?.showClaudeVillePortraits !== false,
  };
}

export function readCockpitUiPrefs(storage?: StorageLike | null): CockpitUiPrefs {
  const parsed = safeReadJson(resolveStorage(storage), PERSISTENCE_KEYS.prefs);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return DEFAULT_COCKPIT_UI_PREFS;
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  return {
    showRawDelegationTools: record.showRawDelegationTools === true,
    ...(isValidStreamWidth(record.streamWidth) ? { streamWidth: record.streamWidth } : {}),
    ...(typeof record.sidebarCollapsed === "boolean"
      ? { sidebarCollapsed: record.sidebarCollapsed }
      : {}),
    ...(typeof record.settledShelfExpanded === "boolean"
      ? { settledShelfExpanded: record.settledShelfExpanded }
      : {}),
    ...(typeof record.showClaudeVillePortraits === "boolean"
      ? { showClaudeVillePortraits: record.showClaudeVillePortraits }
      : {}),
  };
}

export function writeCockpitUiPrefs(prefs: CockpitUiPrefs, storage?: StorageLike | null): boolean {
  return safeWriteJson(resolveStorage(storage), PERSISTENCE_KEYS.prefs, {
    showRawDelegationTools: prefs.showRawDelegationTools === true,
    ...(isValidStreamWidth(prefs.streamWidth) ? { streamWidth: prefs.streamWidth } : {}),
    ...(typeof prefs.sidebarCollapsed === "boolean"
      ? { sidebarCollapsed: prefs.sidebarCollapsed }
      : {}),
    ...(typeof prefs.settledShelfExpanded === "boolean"
      ? { settledShelfExpanded: prefs.settledShelfExpanded }
      : {}),
    ...(typeof prefs.showClaudeVillePortraits === "boolean"
      ? { showClaudeVillePortraits: prefs.showClaudeVillePortraits }
      : {}),
  });
}

export function readPersistedUiPrefs(storage?: StorageLike | null): PersistedUiPrefs {
  return resolveCockpitUiPrefs(readCockpitUiPrefs(storage));
}

export function writePersistedUiPrefs(
  prefs: CockpitUiPrefs,
  storage?: StorageLike | null,
): boolean {
  return writeCockpitUiPrefs(resolveCockpitUiPrefs(prefs), storage);
}

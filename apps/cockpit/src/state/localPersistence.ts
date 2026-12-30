import type {
  WireChatAttachment,
  WireModelSelection,
  WireProviderInteractionMode,
  WireRuntimeMode,
  WireThreadEnvMode,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { BoardSelectionItem } from "./htmlRenderBridge.ts";
import type { ScrollAnchor } from "./passageAnchor.ts";

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedNavigationState {
  readonly activeThreadId: string | null;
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
  readonly suppressedRosterIds?: ReadonlyArray<string>;
  readonly updatedAtMs?: number;
}

export interface ThreadScrollPosition {
  readonly scrollTop: number;
  readonly followBottom: boolean;
  readonly anchor?: ScrollAnchor;
}

export type CockpitStreamWidth = "comfortable" | "wide" | "full";

/** How aggressively the thread timeline folds work between prompt and answer. */
export type ToolGroupingMode = "off" | "routine" | "turns";

const DEFAULT_TOOL_GROUPING_MODE: ToolGroupingMode = "turns";

/** How loud the Nightrunner HUD chrome is; mirrored to `data-hud` on the document root. */
export type HudIntensity = "stealth" | "tactical" | "overdrive";

const DEFAULT_HUD_INTENSITY: HudIntensity = "tactical";

export interface CockpitUiPrefs {
  readonly showRawDelegationTools: boolean;
  readonly toolGroupingMode?: ToolGroupingMode;
  readonly streamWidth?: CockpitStreamWidth;
  readonly sidebarCollapsed?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly showClaudeVillePortraits?: boolean;
  readonly hudIntensity?: HudIntensity;
}

export interface PersistedUiPrefs {
  readonly showRawDelegationTools: boolean;
  readonly toolGroupingMode: ToolGroupingMode;
  readonly streamWidth: CockpitStreamWidth;
  readonly sidebarCollapsed: boolean;
  readonly settledShelfExpanded: boolean;
  readonly showClaudeVillePortraits: boolean;
  readonly hudIntensity: HudIntensity;
}

export const DEFAULT_COCKPIT_UI_PREFS: CockpitUiPrefs = {
  showRawDelegationTools: false,
};

export const DEFAULT_PERSISTED_UI_PREFS: PersistedUiPrefs = {
  showRawDelegationTools: false,
  toolGroupingMode: DEFAULT_TOOL_GROUPING_MODE,
  streamWidth: "comfortable",
  sidebarCollapsed: false,
  settledShelfExpanded: false,
  showClaudeVillePortraits: true,
  hudIntensity: DEFAULT_HUD_INTENSITY,
};

export const PERSISTENCE_KEYS = {
  navigation: "hobotnica.cockpit.v1.navigation",
  drafts: "hobotnica.cockpit.v1.drafts",
  scrollPositions: "hobotnica.cockpit.v1.scroll",
  prefs: "hobotnica.cockpit.v1.prefs",
  boards: "hobotnica.cockpit.v1.boards",
  boardNotes: "hobotnica.cockpit.v1.boardNotes",
  themeCache: "hobotnica.cockpit.v1.theme",
} as const;

const MAX_PERSISTED_THREADS = 100;
const BOARD_NOTE_PREFIX = "hobotnica.cockpit.v2.boardNote:";
const BOARD_SELECTION_PREFIX = "hobotnica.cockpit.v2.boardSelection:";
const DRAFTS_KEY_PREFIX = "hobotnica.cockpit.v2.draft:";

export function resolveStorage(override?: StorageLike | null): StorageLike | null {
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
  return Object.fromEntries(
    ranked.slice(ranked.length - maxEntries).map(({ threadId, draft }) => [threadId, draft]),
  );
}

export function readPersistedNavigation(storage?: StorageLike | null): PersistedNavigationState {
  const parsed = safeReadJson(resolveStorage(storage), PERSISTENCE_KEYS.navigation);
  if (typeof parsed !== "object" || parsed === null) {
    return { activeThreadId: null };
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  const activeThreadId =
    typeof record.activeThreadId === "string" && record.activeThreadId.length > 0
      ? record.activeThreadId
      : null;
  return { activeThreadId };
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

export function isPersistableDraft(draft: ComposerDraft, legacy = false): boolean {
  return (
    draft.text !== "" ||
    draft.attachments.length > 0 ||
    (Array.isArray(draft.suppressedRosterIds) && draft.suppressedRosterIds.length > 0) ||
    // The legacy post-send reset explicitly stamped ultrathink false, even for empty drafts.
    (draft.modelSelection != null && !(legacy && draft.ultrathink === false)) ||
    draft.interactionMode !== undefined ||
    draft.runtimeMode !== undefined ||
    draft.workspaceMode !== undefined ||
    Boolean(draft.baseRef) ||
    draft.ultrathink === true
  );
}

function readDraftKeys(storage: StorageLike): Map<string, ComposerDraft | undefined> {
  const drafts = new Map<string, ComposerDraft | undefined>();
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(DRAFTS_KEY_PREFIX)) continue;
    const draft = safeReadJson(storage, key);
    drafts.set(
      key.slice(DRAFTS_KEY_PREFIX.length),
      isValidDraft(draft) && isPersistableDraft(draft) ? draft : undefined,
    );
  }
  return drafts;
}

function readLegacyDrafts(storage: StorageLike): Record<string, unknown> | null {
  const legacy = safeReadJson(storage, PERSISTENCE_KEYS.drafts);
  return typeof legacy === "object" && legacy !== null && !Array.isArray(legacy)
    ? (legacy as Record<string, unknown>)
    : null;
}

function writeLegacyDrafts(storage: StorageLike, drafts: Record<string, unknown>): boolean {
  if (Object.keys(drafts).length > 0)
    return safeWriteJson(storage, PERSISTENCE_KEYS.drafts, drafts);
  storage.removeItem(PERSISTENCE_KEYS.drafts);
  return true;
}

export function removePersistedDraft(threadId: string, storage?: StorageLike | null): boolean {
  const resolved = resolveStorage(storage);
  if (resolved === null) return false;
  try {
    const legacy = readLegacyDrafts(resolved);
    if (legacy !== null && Object.hasOwn(legacy, threadId)) {
      delete legacy[threadId];
      if (!writeLegacyDrafts(resolved, legacy)) return false;
    }
    resolved.removeItem(DRAFTS_KEY_PREFIX + threadId);
    return true;
  } catch {
    return false;
  }
}

export function writePersistedDraft(
  threadId: string,
  draft: ComposerDraft,
  storage?: StorageLike | null,
): boolean {
  return isPersistableDraft(draft)
    ? safeWriteJson(resolveStorage(storage), DRAFTS_KEY_PREFIX + threadId, draft)
    : removePersistedDraft(threadId, storage);
}

export function prunePersistedDrafts(storage?: StorageLike | null): void {
  const resolved = resolveStorage(storage);
  if (resolved === null) return;
  try {
    // Count keys before parsing any draft: the other cockpit keys share this storage.
    let draftKeys = 0;
    for (let index = 0; index < resolved.length; index += 1) {
      if (resolved.key(index)?.startsWith(DRAFTS_KEY_PREFIX)) draftKeys += 1;
    }
    if (draftKeys <= MAX_PERSISTED_THREADS) return;
    const entries = readDraftKeys(resolved);
    const drafts = Object.fromEntries(
      [...entries].filter((entry): entry is [string, ComposerDraft] => entry[1] !== undefined),
    );
    const kept = pruneDraftsLru(drafts, MAX_PERSISTED_THREADS);
    for (const threadId of entries.keys()) {
      if (!Object.hasOwn(kept, threadId)) removePersistedDraft(threadId, resolved);
    }
  } catch {
    // Drafts are still usable when browser storage becomes unavailable.
  }
}

export function readPersistedDrafts(
  storage?: StorageLike | null,
): Readonly<Record<string, ComposerDraft>> {
  const resolved = resolveStorage(storage);
  if (resolved === null) return {};
  let result: Record<string, ComposerDraft> = {};
  try {
    const perKey = readDraftKeys(resolved);
    const drafts = new Map<string, ComposerDraft>();
    for (const [threadId, draft] of perKey) {
      if (draft !== undefined) drafts.set(threadId, draft);
    }
    const legacy = readLegacyDrafts(resolved);
    if (legacy !== null) {
      for (const [threadId, draft] of Object.entries(legacy)) {
        if (!perKey.has(threadId) && isValidDraft(draft) && isPersistableDraft(draft, true)) {
          drafts.set(threadId, draft);
        }
      }
    }
    result = pruneDraftsLru(Object.fromEntries(drafts), MAX_PERSISTED_THREADS);
    if (legacy !== null) {
      const remaining: [string, ComposerDraft][] = [];
      for (const [threadId, draft] of Object.entries(result)) {
        if (
          !perKey.has(threadId) &&
          resolved.getItem(DRAFTS_KEY_PREFIX + threadId) === null &&
          !writePersistedDraft(threadId, draft, resolved)
        ) {
          remaining.push([threadId, draft]);
        }
      }
      writeLegacyDrafts(resolved, Object.fromEntries(remaining));
    }
    if (drafts.size > MAX_PERSISTED_THREADS) prunePersistedDrafts(resolved);
  } catch {
    // Keep any drafts already read if migration or storage enumeration fails.
  }
  return result;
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

export interface BoardSelectionEntry {
  readonly items: ReadonlyArray<BoardSelectionItem>;
  readonly updatedAtMs: number;
}

function isPersistedBoardItem(value: unknown): value is BoardSelectionItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Readonly<Record<string, unknown>>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.id.length <= 64 &&
    (item.state === "pick" ||
      item.state === "reject" ||
      item.state === "like" ||
      item.state === "note") &&
    (item.label === undefined || (typeof item.label === "string" && item.label.length <= 120)) &&
    (item.note === undefined || (typeof item.note === "string" && item.note.length <= 240))
  );
}

export interface BoardOperatorNoteEntry {
  readonly note: string;
  readonly updatedAtMs: number;
}

/** Keeps the most recently updated entries of a per-board map. */
export function pruneBoardEntriesLru<T extends { readonly updatedAtMs: number }>(
  boards: Readonly<Record<string, T>>,
): Record<string, T> {
  const entries = Object.entries(boards);
  if (entries.length <= MAX_PERSISTED_THREADS) return { ...boards };
  return Object.fromEntries(
    entries
      .map((entry, index) => ({ entry, index }))
      .toSorted((a, b) => a.entry[1].updatedAtMs - b.entry[1].updatedAtMs || a.index - b.index)
      .slice(-MAX_PERSISTED_THREADS)
      .map(({ entry }) => entry),
  );
}

/** One storage key per board, so two windows editing different boards never overwrite each other. */
interface BoardRecord<T> {
  readonly prefix: string;
  /** The single v1 record these keys replace. */
  readonly legacyKey: string;
  readonly parse: (value: unknown) => T | null;
}

const boardUpdatedAtMs = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const BOARD_NOTES: BoardRecord<BoardOperatorNoteEntry> = {
  prefix: BOARD_NOTE_PREFIX,
  legacyKey: PERSISTENCE_KEYS.boardNotes,
  parse: (value) => {
    const entry = value as Partial<BoardOperatorNoteEntry> | null;
    return typeof entry?.note === "string" && entry.note.length > 0
      ? { note: entry.note, updatedAtMs: boardUpdatedAtMs(entry.updatedAtMs) }
      : null;
  },
};

const BOARD_SELECTIONS: BoardRecord<BoardSelectionEntry> = {
  prefix: BOARD_SELECTION_PREFIX,
  legacyKey: PERSISTENCE_KEYS.boards,
  parse: (value) => {
    const entry = value as Partial<BoardSelectionEntry> | null;
    return Array.isArray(entry?.items) &&
      entry.items.length <= 64 &&
      entry.items.every(isPersistedBoardItem)
      ? { items: entry.items, updatedAtMs: boardUpdatedAtMs(entry.updatedAtMs) }
      : null;
  },
};

function readPerKeyBoards<T>(
  storage: StorageLike,
  { prefix, parse }: BoardRecord<T>,
): Map<string, T> {
  const boards = new Map<string, T>();
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const entry = parse(safeReadJson(storage, key));
    if (entry !== null) boards.set(key.slice(prefix.length), entry);
  }
  return boards;
}

function readLegacyBoardRecord(
  storage: StorageLike,
  legacyKey: string,
): Record<string, unknown> | null {
  const legacy = safeReadJson(storage, legacyKey);
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return null;
  if ("perKey" in legacy && legacy.perKey === true) {
    storage.removeItem(legacyKey);
    return null;
  }
  return legacy as Record<string, unknown>;
}

function writeLegacyBoardRecord(
  storage: StorageLike,
  legacyKey: string,
  entries: Record<string, unknown>,
): void {
  if (Object.keys(entries).length > 0) {
    safeWriteJson(storage, legacyKey, entries);
  } else {
    storage.removeItem(legacyKey);
  }
}

function storedBoards<T>(storage: StorageLike, record: BoardRecord<T>): Record<string, T> {
  const boards = readPerKeyBoards(storage, record);
  const legacy = readLegacyBoardRecord(storage, record.legacyKey);
  if (legacy !== null) {
    const remaining: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(legacy)) {
      if (boards.has(key)) continue;
      const entry = record.parse(value);
      if (entry === null) continue;
      boards.set(key, entry);
      if (!safeWriteJson(storage, record.prefix + key, entry)) remaining[key] = value;
    }
    writeLegacyBoardRecord(storage, record.legacyKey, remaining);
  }
  return Object.fromEntries(boards);
}

function readBoards<T extends { readonly updatedAtMs: number }>(
  record: BoardRecord<T>,
  storage?: StorageLike | null,
): Readonly<Record<string, T>> {
  const resolved = resolveStorage(storage);
  if (!resolved) return {};
  try {
    return pruneBoardEntriesLru(storedBoards(resolved, record));
  } catch {
    return {};
  }
}

/** Writes only `dirtyKeys`, dropping each from the set once it is stored. */
function writeBoards<T extends { readonly updatedAtMs: number }>(
  record: BoardRecord<T>,
  boards: Readonly<Record<string, T>>,
  storage: StorageLike | null | undefined,
  dirtyKeys: Set<string>,
): boolean {
  if (dirtyKeys.size === 0) return true;
  const resolved = resolveStorage(storage);
  if (!resolved) return false;
  try {
    const cleared = new Set<string>();
    let wroteAny = false;
    for (const key of dirtyKeys) {
      const entry = Object.hasOwn(boards, key) ? boards[key] : undefined;
      if (entry === undefined) {
        resolved.removeItem(record.prefix + key);
        cleared.add(key);
      } else if (!safeWriteJson(resolved, record.prefix + key, entry)) {
        continue;
      } else {
        wroteAny = true;
      }
      dirtyKeys.delete(key);
    }
    if (cleared.size > 0) {
      const legacy = readLegacyBoardRecord(resolved, record.legacyKey);
      if (legacy !== null) {
        let changed = false;
        for (const key of cleared) {
          if (Object.hasOwn(legacy, key)) {
            delete legacy[key];
            changed = true;
          }
        }
        if (changed) writeLegacyBoardRecord(resolved, record.legacyKey, legacy);
      }
    }
    if (wroteAny && resolved.length > MAX_PERSISTED_THREADS) {
      const saved = Object.fromEntries(readPerKeyBoards(resolved, record));
      const kept = pruneBoardEntriesLru(saved);
      for (const key of Object.keys(saved)) {
        if (!Object.hasOwn(kept, key)) resolved.removeItem(record.prefix + key);
      }
    }
    return dirtyKeys.size === 0;
  } catch {
    return false;
  }
}

export function readPersistedBoardSelections(storage?: StorageLike | null) {
  return readBoards(BOARD_SELECTIONS, storage);
}

export function writePersistedBoardSelections(
  boards: Readonly<Record<string, BoardSelectionEntry>>,
  storage?: StorageLike | null,
  dirtyKeys = new Set(Object.keys(boards)),
): boolean {
  return writeBoards(BOARD_SELECTIONS, boards, storage, dirtyKeys);
}

export function readPersistedBoardOperatorNotes(storage?: StorageLike | null) {
  return readBoards(BOARD_NOTES, storage);
}

export function writePersistedBoardOperatorNotes(
  notes: Readonly<Record<string, BoardOperatorNoteEntry>>,
  storage?: StorageLike | null,
  dirtyKeys = new Set(Object.keys(notes)),
): boolean {
  return writeBoards(BOARD_NOTES, notes, storage, dirtyKeys);
}

function isValidStreamWidth(value: unknown): value is CockpitStreamWidth {
  return value === "comfortable" || value === "wide" || value === "full";
}

export function isHudIntensity(value: unknown): value is HudIntensity {
  return value === "stealth" || value === "tactical" || value === "overdrive";
}

export function isToolGroupingMode(value: unknown): value is ToolGroupingMode {
  return value === "off" || value === "routine" || value === "turns";
}

export function resolveCockpitUiPrefs(
  prefs: Partial<CockpitUiPrefs> | null | undefined,
): PersistedUiPrefs {
  const toolGroupingMode: ToolGroupingMode = isToolGroupingMode(prefs?.toolGroupingMode)
    ? prefs.toolGroupingMode
    : DEFAULT_TOOL_GROUPING_MODE;
  return {
    showRawDelegationTools: prefs?.showRawDelegationTools === true,
    toolGroupingMode,
    streamWidth: isValidStreamWidth(prefs?.streamWidth) ? prefs.streamWidth : "comfortable",
    sidebarCollapsed: prefs?.sidebarCollapsed === true,
    settledShelfExpanded: prefs?.settledShelfExpanded === true,
    showClaudeVillePortraits: prefs?.showClaudeVillePortraits !== false,
    hudIntensity: isHudIntensity(prefs?.hudIntensity) ? prefs.hudIntensity : DEFAULT_HUD_INTENSITY,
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
    // Older records stored a `summarizeRoutineTools` flag instead; it is read here, never written.
    ...(isToolGroupingMode(record.toolGroupingMode)
      ? { toolGroupingMode: record.toolGroupingMode }
      : record.summarizeRoutineTools === true
        ? { toolGroupingMode: "routine" as const }
        : {}),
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
    ...(isHudIntensity(record.hudIntensity) ? { hudIntensity: record.hudIntensity } : {}),
  };
}

export function writeCockpitUiPrefs(prefs: CockpitUiPrefs, storage?: StorageLike | null): boolean {
  return safeWriteJson(resolveStorage(storage), PERSISTENCE_KEYS.prefs, {
    showRawDelegationTools: prefs.showRawDelegationTools === true,
    ...(isToolGroupingMode(prefs.toolGroupingMode)
      ? { toolGroupingMode: prefs.toolGroupingMode }
      : {}),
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
    ...(isHudIntensity(prefs.hudIntensity) ? { hudIntensity: prefs.hudIntensity } : {}),
  });
}

export function readPersistedUiPrefs(storage?: StorageLike | null): PersistedUiPrefs {
  return resolveCockpitUiPrefs(readCockpitUiPrefs(storage));
}

/** Writes `patch` over the stored record, keeping preferences another window changed. */
export function patchPersistedUiPrefs(
  patch: Partial<PersistedUiPrefs>,
  fallback: PersistedUiPrefs,
  storage?: StorageLike | null,
): boolean {
  const stored = readCockpitUiPrefs(storage);
  const base = stored === DEFAULT_COCKPIT_UI_PREFS ? fallback : resolveCockpitUiPrefs(stored);
  return writeCockpitUiPrefs({ ...base, ...patch }, storage);
}

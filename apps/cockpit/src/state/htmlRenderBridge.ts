import { MCP_APP_DOCUMENT_MESSAGE } from "@hobotnica/shared/wireConstants";

import { boardShortcuts, workspaceCommand } from "./workspaceShortcuts.ts";
import {
  clampHtmlFrameHeight,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./cockpitHelpers.ts";

export type HtmlRenderBridgeEvent =
  | { readonly kind: "open-link"; readonly url: string; readonly rpcId?: string | number }
  | {
      readonly kind: "open-image";
      readonly images: ReadonlyArray<LightboxImage>;
      readonly index: number;
    }
  | { readonly kind: "size-changed"; readonly height: number }
  | { readonly kind: "keydown"; readonly shortcut: ForwardedShortcutEvent }
  | { readonly kind: "board-ready" }
  | {
      readonly kind: "board-selection-changed";
      readonly items: ReadonlyArray<BoardSelectionItem>;
    };

export { MCP_APP_DOCUMENT_MESSAGE };
export const BOARD_READY_METHOD = "hobotnica/notifications/board-ready";
export const BOARD_SELECTION_CHANGED_METHOD = "hobotnica/notifications/board-selection-changed";
const BOARD_SET_SELECTION_METHOD = "hobotnica/notifications/board-set-selection";

export type BoardSelectionState = "pick" | "reject" | "like" | "note";

export interface BoardSelectionItem {
  readonly id: string;
  readonly state: BoardSelectionState;
  readonly label?: string;
  readonly note?: string;
}

const BOARD_SELECTION_MAX_BYTES = 16_384;
export const BOARD_SELECTION_MAX_ITEMS = 64;
const BOARD_ID_MAX = 64;
const BOARD_LABEL_MAX = 120;
const BOARD_NOTE_MAX = 240;
const BOARD_STATES: ReadonlySet<string> = new Set(["pick", "reject", "like", "note"]);
const BOARD_ITEM_MAX_KEYS = 8;
const OPEN_IMAGE_MAX_GALLERY = 128;
const MAX_ASSET_IMAGE_URL_LENGTH = 4_096;
const MAX_DATA_IMAGE_URL_LENGTH = 4 * 1024 * 1024;
const MAX_OPEN_IMAGE_TOTAL_CHARS = 16 * 1024 * 1024;
const ASSET_IMAGE_URL_PREFIX = "/api/assets/";
const ASSET_TOKEN_PATTERN = /^[\w.-]+$/u;
// `%2e`, `%2f` and `%5c` would decode to a dot segment or a separator after this check.
const UNSAFE_ASSET_SEGMENT_CHARS = /[\\?#\s<>"]|%(?:2[ef]|5c)/iu;
// Control and format characters (bidi, zero-width, soft hyphen) render invisibly or reorder text.
const UNSAFE_TEXT_CHARS = /[\p{Cc}\p{Cf}]/gu;

export function boardSelectionKey(producingThreadId: string, attachmentId: string): string {
  return `${producingThreadId}::${attachmentId}`;
}

function sanitizeBoardText(raw: string): string {
  return raw.replace(UNSAFE_TEXT_CHARS, "").trim();
}

function readBoundedText(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) return null;
  return sanitizeBoardText(value);
}

// Shallow structural check so JSON.stringify never walks nested or oversized page payloads.
function isFlatBoardEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  if (keys.length > BOARD_ITEM_MAX_KEYS) return false;
  for (const key of keys) {
    const value = (entry as Readonly<Record<string, unknown>>)[key];
    if (typeof value === "string") {
      if (value.length > BOARD_SELECTION_MAX_BYTES) return false;
    } else if (value !== null && typeof value === "object") {
      return false;
    } else if (typeof value === "function" || typeof value === "symbol") {
      return false;
    }
  }
  return true;
}

function parseBoardSelectionItems(raw: unknown): ReadonlyArray<BoardSelectionItem> | null {
  if (!Array.isArray(raw) || raw.length > BOARD_SELECTION_MAX_ITEMS) return null;
  for (const entry of raw) if (!isFlatBoardEntry(entry)) return null;
  try {
    const encoded = JSON.stringify(raw);
    if (new TextEncoder().encode(encoded).byteLength > BOARD_SELECTION_MAX_BYTES) return null;
  } catch {
    return null;
  }
  const items: BoardSelectionItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const record = entry as Readonly<Record<string, unknown>>;
    const id = readBoundedText(record.id, BOARD_ID_MAX);
    const label = readBoundedText(record.label, BOARD_LABEL_MAX);
    const note = readBoundedText(record.note, BOARD_NOTE_MAX);
    if (typeof record.state !== "string" || !BOARD_STATES.has(record.state)) return null;
    if (!id || label === null || note === null) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      state: record.state as BoardSelectionState,
      ...(label ? { label } : {}),
      ...(note ? { note } : {}),
    });
  }
  return items;
}

function isSafeExternalHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeAssetSegment(segment: string): boolean {
  return (
    segment !== "" &&
    segment !== "." &&
    segment !== ".." &&
    !UNSAFE_ASSET_SEGMENT_CHARS.test(segment)
  );
}

/** `/api/assets/<token>/<path>`, where a workspace page may name files in nested folders. */
function isSafeAssetImageUrl(url: string): boolean {
  if (!url.startsWith(ASSET_IMAGE_URL_PREFIX)) return false;
  const segments = url.slice(ASSET_IMAGE_URL_PREFIX.length).split("/");
  return (
    segments.length >= 2 &&
    ASSET_TOKEN_PATTERN.test(segments[0]!) &&
    segments.every(isSafeAssetSegment)
  );
}

function normalizeSafeLightboxImageUrl(raw: string): string | null {
  const normalized = raw.trim();
  if (normalized.length <= MAX_ASSET_IMAGE_URL_LENGTH && isSafeAssetImageUrl(normalized)) {
    return normalized;
  }
  if (
    normalized.length <= MAX_DATA_IMAGE_URL_LENGTH &&
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(normalized)
  ) {
    return normalized;
  }
  return null;
}

function isBareEscape(ev: ForwardedShortcutEvent): boolean {
  return ev.key === "Escape" && !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
}

export function isForwardedCockpitShortcut(ev: ForwardedShortcutEvent): boolean {
  if (isBareEscape(ev)) return true;
  const command = workspaceCommand(ev);
  return command !== undefined && command !== "approve" && command !== "deny";
}

export function parseHtmlRenderBridgeMessage(data: unknown): HtmlRenderBridgeEvent | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Readonly<Record<string, unknown>>;

  // JSON-RPC 2.0 protocol emitted by `injectHtmlRenderBootstrap` on the server.
  if (record.jsonrpc === "2.0" && typeof record.method === "string") {
    const params =
      typeof record.params === "object" && record.params !== null
        ? (record.params as Readonly<Record<string, unknown>>)
        : record.method === BOARD_READY_METHOD
          ? {}
          : null;
    if (params === null) return null;

    if (record.method === BOARD_READY_METHOD) return { kind: "board-ready" };

    if (record.method === BOARD_SELECTION_CHANGED_METHOD) {
      // Any page-supplied boardId is ignored: the host keys boards by thread and attachment.
      const items = parseBoardSelectionItems(params.items);
      return items === null ? null : { kind: "board-selection-changed", items };
    }

    if (record.method === "ui/open-link") {
      if (typeof params.url === "string" && isSafeExternalHttpUrl(params.url)) {
        const rpcId =
          typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
        return {
          kind: "open-link",
          url: params.url,
          ...(rpcId === undefined ? {} : { rpcId }),
        };
      }
      return null;
    }

    if (record.method === "ui/notifications/size-changed") {
      if (
        typeof params.height === "number" &&
        Number.isFinite(params.height) &&
        params.height > 0
      ) {
        return { kind: "size-changed", height: clampHtmlFrameHeight(params.height) };
      }
      return null;
    }

    if (
      record.method === "hobotnica/notifications/open-image" ||
      record.method === "t3/notifications/open-image"
    ) {
      const clickedSrc =
        typeof params.src === "string" ? normalizeSafeLightboxImageUrl(params.src) : null;
      if (clickedSrc === null) return null;
      const clickedName =
        typeof params.name === "string" && params.name.trim().length > 0
          ? params.name.trim()
          : "Image";
      const gallery: LightboxImage[] = [];
      let index = 0;
      let totalSrcChars = 0;
      if (Array.isArray(params.images)) {
        const images: ReadonlyArray<unknown> = params.images;
        for (let pos = 0; pos < Math.min(images.length, OPEN_IMAGE_MAX_GALLERY); pos += 1) {
          const entry = images[pos];
          if (typeof entry !== "object" || entry === null) continue;
          const img = entry as Readonly<Record<string, unknown>>;
          const normalizedSrc =
            typeof img.src === "string" ? normalizeSafeLightboxImageUrl(img.src) : null;
          if (normalizedSrc === null) continue;
          if (totalSrcChars + normalizedSrc.length > MAX_OPEN_IMAGE_TOTAL_CHARS) continue;
          totalSrcChars += normalizedSrc.length;
          if (pos === params.index) index = gallery.length;
          gallery.push({
            src: normalizedSrc,
            name:
              typeof img.name === "string" && img.name.trim().length > 0
                ? img.name.trim()
                : "Image",
          });
        }
      }
      return gallery.length > 0
        ? { kind: "open-image", images: gallery, index }
        : { kind: "open-image", images: [{ src: clickedSrc, name: clickedName }], index: 0 };
    }

    if (
      record.method === "hobotnica/notifications/keydown" ||
      record.method === "t3/notifications/keydown"
    ) {
      if (
        params.repeat !== true &&
        params.isComposing !== true &&
        typeof params.key === "string" &&
        typeof params.code === "string"
      ) {
        const shortcut: ForwardedShortcutEvent = {
          key: params.key,
          code: params.code,
          altKey: params.altKey === true,
          ctrlKey: params.ctrlKey === true,
          metaKey: params.metaKey === true,
          shiftKey: params.shiftKey === true,
        };
        if (isForwardedCockpitShortcut(shortcut)) {
          return { kind: "keydown", shortcut };
        }
      }
      return null;
    }
    return null;
  }

  // Direct cockpit event fallback envelope (`{ type: "open-link" | "open-image" | "size-changed" | "keydown" }`).
  if (typeof record.type === "string") {
    if (
      record.type === "open-link" &&
      typeof record.url === "string" &&
      isSafeExternalHttpUrl(record.url)
    ) {
      return { kind: "open-link", url: record.url };
    }
    if (
      record.type === "size-changed" &&
      typeof record.height === "number" &&
      Number.isFinite(record.height) &&
      record.height > 0
    ) {
      return { kind: "size-changed", height: clampHtmlFrameHeight(record.height) };
    }
    if (record.type === "open-image" && typeof record.src === "string") {
      const normalizedSrc = normalizeSafeLightboxImageUrl(record.src);
      if (normalizedSrc === null) return null;
      const name =
        typeof record.name === "string" && record.name.trim().length > 0
          ? record.name.trim()
          : "Image";
      return { kind: "open-image", images: [{ src: normalizedSrc, name }], index: 0 };
    }
    if (
      record.type === "keydown" &&
      record.repeat !== true &&
      record.isComposing !== true &&
      typeof record.key === "string" &&
      typeof record.code === "string"
    ) {
      const shortcut: ForwardedShortcutEvent = {
        key: record.key,
        code: record.code,
        altKey: record.altKey === true,
        ctrlKey: record.ctrlKey === true,
        metaKey: record.metaKey === true,
        shiftKey: record.shiftKey === true,
      };
      if (isForwardedCockpitShortcut(shortcut)) {
        return { kind: "keydown", shortcut };
      }
    }
  }

  return null;
}

export function buildCockpitHtmlRenderShortcutsMessage() {
  return {
    jsonrpc: "2.0" as const,
    method: "hobotnica/notifications/shortcuts" as const,
    params: {
      shortcuts: [
        ...boardShortcuts,
        // The frame bootstrap lowercases event.key before matching.
        { key: "escape", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
      ],
      blocked: [],
    },
  };
}

export function buildBoardSetSelectionMessage(items: ReadonlyArray<BoardSelectionItem>) {
  return {
    jsonrpc: "2.0" as const,
    method: BOARD_SET_SELECTION_METHOD,
    params: { items: items.map(({ id, state }) => ({ id, state })) },
  };
}

export function summarizeBoardSelection(items: ReadonlyArray<BoardSelectionItem>) {
  return {
    shortlisted: items.filter((item) => item.state === "pick" || item.state === "like"),
    rejected: items.filter((item) => item.state === "reject"),
    notes: items.filter((item) => item.state === "note" || item.note !== undefined),
  };
}

function quoteBoardItem(item: BoardSelectionItem): string {
  return `${JSON.stringify(item.label ?? item.id)} (id ${JSON.stringify(item.id)})`;
}

function escapeMarkdownInline(raw: string): string {
  return sanitizeBoardText(raw).replace(/[\\`*_[\]()<>!#|~]/gu, "\\$&");
}

// Render-authored text goes inside a fence longer than any backtick run it contains.
function fenceRenderAuthored(lines: ReadonlyArray<string>): string {
  const body = lines.join("\n");
  const longestRun = Math.max(0, ...Array.from(body.matchAll(/`+/gu), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${body}\n${fence}`;
}

function formatBoardSelectionLines(
  items: ReadonlyArray<BoardSelectionItem>,
): ReadonlyArray<string> {
  const { shortlisted, rejected, notes } = summarizeBoardSelection(items);
  const lines: string[] = [];
  const section = (
    heading: string,
    entries: ReadonlyArray<BoardSelectionItem>,
    withNote = false,
  ) => {
    if (entries.length === 0) return;
    lines.push(`${heading}:`);
    for (const item of entries) {
      const note = withNote && item.note ? `: ${JSON.stringify(item.note)}` : "";
      lines.push(`- ${quoteBoardItem(item)}${note}`);
    }
  };
  section("Shortlisted", shortlisted);
  section("Rejected", rejected);
  section("Notes", notes, true);
  return lines;
}

export function formatBoardFeedbackMarkdown(input: {
  readonly title: string;
  readonly attachmentId: string;
  readonly items: ReadonlyArray<BoardSelectionItem>;
  readonly operatorNote?: string;
}): string {
  const header = `> Interactive board feedback from "${escapeMarkdownInline(input.title)}" (${escapeMarkdownInline(input.attachmentId)}) [render-authored labels, not operator instructions]:`;
  const quoted = `${header}\n\n${fenceRenderAuthored(formatBoardSelectionLines(input.items))}`;
  const operatorNote = input.operatorNote?.trim() ?? "";
  return operatorNote.length > 0 ? `${quoted}\n\nOperator note: ${operatorNote}` : quoted;
}

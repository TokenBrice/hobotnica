import type { OrchestrationV2Subagent, OrchestrationV2TurnItem } from "@hobotnica/contracts";
import { readToolOutputImage, toolOutputImages } from "@hobotnica/shared/toolOutput";

export const STORAGE_CAP_COMMAND_INPUT_BYTES = 16 * 1024;
export const STORAGE_CAP_COMMAND_OUTPUT_BYTES = 64 * 1024;
export const STORAGE_CAP_DYNAMIC_TOOL_INPUT_BYTES = 32 * 1024;
export const STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES = 64 * 1024;
const STORAGE_CAP_SENT_MESSAGE_BYTES = 12 * 1024;
export const STORAGE_CAP_SUBAGENT_PROMPT_BYTES = 32 * 1024;
export const STORAGE_CAP_SUBAGENT_PROGRESS_BYTES = 8 * 1024;
export const STORAGE_CAP_SUBAGENT_RESULT_BYTES = 64 * 1024;

export const HEAD_TRUNCATION_MARKER = "\n… [truncated for storage]";
export const TAIL_TRUNCATION_MARKER = "[… earlier output truncated for storage]\n";

const PRESERVED_DYNAMIC_TOOL_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  "htmlRender",
  "viewedImagePath",
  "sentMessage",
  "waveId",
]);
/** References the cockpit renders; they outrank other preserved metadata when space runs out. */
const MEDIA_REFERENCE_KEYS: ReadonlySet<string> = new Set(["htmlRender", "viewedImagePath"]);
const EMPTY_PRESERVED_KEYS: ReadonlySet<string> = new Set();
/** Below this many bytes a capped entry loses its references, so it is kept whole or dropped. */
const MIN_CAPPED_PRESERVED_BYTES = 64;
/** Room for a comma and the longest "items truncated" note. */
const ARRAY_NOTE_RESERVE_BYTES = 48;
const MAX_STRUCTURED_DEPTH = 32;

type UnknownRecord = Record<string, unknown>;

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function sliceUtf8Head(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  let offset = 0;
  let usedBytes = 0;
  while (offset < value.length) {
    const codePoint = value.codePointAt(offset)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const bytes = utf8CodePointBytes(codePoint);
    if (usedBytes + bytes > maxBytes) break;
    usedBytes += bytes;
    offset += step;
  }
  return value.slice(0, offset);
}

function sliceUtf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  let offset = value.length;
  let usedBytes = 0;
  while (offset > 0) {
    let step = 1;
    let codePoint = value.charCodeAt(offset - 1);
    if (codePoint >= 0xdc00 && codePoint <= 0xdfff && offset >= 2) {
      const high = value.charCodeAt(offset - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        step = 2;
        codePoint = ((high - 0xd800) << 10) + (codePoint - 0xdc00) + 0x10000;
      }
    }
    const bytes = utf8CodePointBytes(codePoint);
    if (usedBytes + bytes > maxBytes) break;
    usedBytes += bytes;
    offset -= step;
  }
  return value.slice(offset);
}

/** Head-preserving UTF-8 truncation that never splits multi-byte characters or surrogate pairs. */
export function truncateUtf8Head(
  value: string,
  maxBytes: number,
  marker = HEAD_TRUNCATION_MARKER,
): string {
  if (maxBytes <= 0) return "";
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (4 bytes per 2-unit surrogate pair).
  if (value.length * 3 <= maxBytes || utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  const markerBytes = utf8ByteLength(marker);
  if (markerBytes >= maxBytes) {
    return sliceUtf8Head(marker, maxBytes);
  }
  return `${sliceUtf8Head(value, maxBytes - markerBytes)}${marker}`;
}

/** Tail-preserving UTF-8 truncation that keeps the most recent output without breaking surrogates. */
export function truncateUtf8Tail(
  value: string,
  maxBytes: number,
  marker = TAIL_TRUNCATION_MARKER,
): string {
  if (maxBytes <= 0) return "";
  if (value.length * 3 <= maxBytes || utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  const markerBytes = utf8ByteLength(marker);
  if (markerBytes >= maxBytes) {
    return sliceUtf8Tail(marker, maxBytes);
  }
  return `${marker}${sliceUtf8Tail(value, maxBytes - markerBytes)}`;
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeJsonBytes(value: unknown): number | undefined {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? undefined : utf8ByteLength(json);
  } catch {
    return undefined;
  }
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  // An index loop also visits the holes of a sparse array.
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!isJsonValue(value[index])) return false;
    }
    return true;
  }
  return (
    isPlainRecord(value) &&
    typeof value.toJSON !== "function" &&
    Object.values(value).every(isJsonValue)
  );
}

/** What a JSON round trip leaves of a tool value; undefined when JSON has no form for it at all. */
export function toJsonValue(value: unknown): unknown {
  try {
    if (isJsonValue(value)) return value;
    const json = JSON.stringify(value);
    return json === undefined ? undefined : JSON.parse(json);
  } catch {
    return "Unserializable tool value";
  }
}

/**
 * Providers can report values such as `undefined` or `1e999` that storage would silently change
 * and the wire codec would reject, so storage and live subscribers must both get the JSON form.
 */
export function normalizeTurnItemJson(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool") return item;
  const { input: rawInput, output: rawOutput, ...rest } = item;
  const input = toJsonValue(rawInput) ?? null;
  const output = toJsonValue(rawOutput);
  return input === rawInput && output === rawOutput
    ? item
    : { ...rest, input, ...(output === undefined ? {} : { output }) };
}

function maybeParsePreservedJsonString(value: string, preservedKeys: ReadonlySet<string>): unknown {
  if (preservedKeys.size === 0) return undefined;
  let mentionsKey = false;
  for (const key of preservedKeys) {
    if (value.includes(`"${key}"`)) {
      mentionsKey = true;
      break;
    }
  }
  if (!mentionsKey) return undefined;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function containsPreservedKey(
  value: unknown,
  preservedKeys: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (preservedKeys.size === 0 || depth > MAX_STRUCTURED_DEPTH) return false;
  if (typeof value === "string") {
    const parsed = maybeParsePreservedJsonString(value, preservedKeys);
    return parsed !== undefined && containsPreservedKey(parsed, preservedKeys, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsPreservedKey(entry, preservedKeys, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as UnknownRecord;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const entry = record[key];
      if (entry === undefined) continue;
      if (preservedKeys.has(key) || containsPreservedKey(entry, preservedKeys, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function truncateStringForJsonBudget(
  value: string,
  maxJsonBytes: number,
  marker = HEAD_TRUNCATION_MARKER,
): string {
  const effectiveMax = Math.max(2, maxJsonBytes);
  const currentJson = JSON.stringify(value);
  if (utf8ByteLength(currentJson) <= effectiveMax) return value;

  const markerJsonBytes = utf8ByteLength(JSON.stringify(marker));
  if (markerJsonBytes > effectiveMax) {
    let lo = 0;
    let hi = effectiveMax - 2;
    let best = "";
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = sliceUtf8Head(marker, mid);
      if (utf8ByteLength(JSON.stringify(candidate)) <= effectiveMax) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  const markerJsonExtra = markerJsonBytes - 2 - utf8ByteLength(marker);
  const initialRawBudget = Math.max(0, effectiveMax - 2 - markerJsonExtra);
  const initialCandidate = truncateUtf8Head(value, initialRawBudget, marker);
  if (utf8ByteLength(JSON.stringify(initialCandidate)) <= effectiveMax) {
    return initialCandidate;
  }

  let lo = utf8ByteLength(marker);
  let hi = initialRawBudget - 1;
  let best = marker;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = truncateUtf8Head(value, mid, marker);
    if (utf8ByteLength(JSON.stringify(candidate)) <= effectiveMax) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function capJsonStringPreservingKeys(
  value: string,
  maxJsonBytes: number,
  preservedKeys: ReadonlySet<string>,
  depth: number,
): string {
  const parsed = maybeParsePreservedJsonString(value, preservedKeys);
  if (parsed === undefined || !containsPreservedKey(parsed, preservedKeys, depth + 1)) {
    return truncateStringForJsonBudget(value, maxJsonBytes);
  }
  const innerBudget = Math.max(2, maxJsonBytes - 2);
  let capped = capJsonNode(parsed, innerBudget, preservedKeys, depth + 1);
  let serialized = JSON.stringify(capped);
  if (serialized === undefined) return truncateStringForJsonBudget(value, maxJsonBytes);
  const encodedBytes = utf8ByteLength(JSON.stringify(serialized));
  if (encodedBytes <= maxJsonBytes) return serialized;

  const scale = innerBudget / Math.max(1, encodedBytes);
  const tightenedBudget = Math.max(2, Math.floor(innerBudget * scale) - 32);
  capped = capJsonNode(parsed, tightenedBudget, preservedKeys, depth + 1);
  serialized = JSON.stringify(capped);
  if (serialized !== undefined && utf8ByteLength(JSON.stringify(serialized)) <= maxJsonBytes) {
    return serialized;
  }
  // Escaping nested quotes can change the ratio after shrinking the inner record.
  // Serialized JSON contains no raw controls, so an outer string needs at most 2x plus its quotes.
  const safeBudget = Math.floor((maxJsonBytes - 2) / 2);
  if (safeBudget >= 2) {
    const fallback = JSON.stringify(capJsonNode(parsed, safeBudget, preservedKeys, depth + 1));
    if (fallback !== undefined && utf8ByteLength(JSON.stringify(fallback)) <= maxJsonBytes)
      return fallback;
  }
  return truncateStringForJsonBudget(serialized ?? value, maxJsonBytes);
}

interface PreservedEntry {
  readonly value: unknown;
  /** Bytes spent besides the value: an object entry's key and colon. */
  readonly headerBytes: number;
  readonly valueBytes: number;
}

/**
 * Shares the remaining bytes between entries holding preserved keys. Once an equal share is too
 * small to keep a reference, the smallest entries stay whole and the rest are dropped.
 */
function fitPreservedEntries<Entry extends PreservedEntry>(
  entries: ReadonlyArray<Entry>,
  remainingBytes: () => number,
  preservedKeys: ReadonlySet<string>,
  depth: number,
  store: (entry: Entry, value: unknown, valueBytes: number) => void,
): number {
  const ranked = entries
    .map((entry) => ({
      entry,
      rank: containsPreservedKey(entry.value, MEDIA_REFERENCE_KEYS, depth + 1) ? 0 : 1,
      bytes: entry.headerBytes + entry.valueBytes,
    }))
    .sort((left, right) => left.rank - right.rank || left.bytes - right.bytes);
  let dropped = 0;
  for (const [index, { entry }] of ranked.entries()) {
    const available = remainingBytes();
    const share = Math.floor(available / (ranked.length - index));
    const budget =
      (share - entry.headerBytes >= MIN_CAPPED_PRESERVED_BYTES ? share : available) -
      entry.headerBytes;
    if (entry.valueBytes > budget && budget < MIN_CAPPED_PRESERVED_BYTES) {
      dropped += 1;
      continue;
    }
    const fits = entry.valueBytes <= budget;
    const value = fits ? entry.value : capJsonNode(entry.value, budget, preservedKeys, depth + 1);
    const valueBytes = fits ? entry.valueBytes : (safeJsonBytes(value) ?? 4);
    if (valueBytes > budget) {
      dropped += 1;
      continue;
    }
    store(entry, value, valueBytes);
  }
  return dropped;
}

function capArrayNode(
  value: ReadonlyArray<unknown>,
  maxJsonBytes: number,
  preservedKeys: ReadonlySet<string>,
  depth: number,
): Array<unknown> {
  const totalCount = value.length;
  if (totalCount === 0) return [];

  const protectedIndices: Array<number> = [];
  const normalIndices: Array<number> = [];
  const entrySizes = new Array<number>(totalCount);
  for (let index = 0; index < totalCount; index += 1) {
    const entry = value[index];
    entrySizes[index] = safeJsonBytes(entry) ?? 4;
    if (containsPreservedKey(entry, preservedKeys, depth + 1)) {
      protectedIndices.push(index);
    } else {
      normalIndices.push(index);
    }
  }

  const results = new Map<number, unknown>();
  let usedBytes = 2; // []
  let keptCount = 0;
  const addEntry = (index: number, nextValue: unknown) => {
    const bytes = safeJsonBytes(nextValue) ?? 4;
    usedBytes += bytes + (keptCount > 0 ? 1 : 0);
    keptCount += 1;
    results.set(index, nextValue);
  };

  let droppedCount = fitPreservedEntries(
    protectedIndices.map((index) => ({
      index,
      value: value[index],
      headerBytes: 0,
      valueBytes: entrySizes[index]!,
    })),
    () => maxJsonBytes - usedBytes - (keptCount > 0 ? 1 : 0) - ARRAY_NOTE_RESERVE_BYTES,
    preservedKeys,
    depth,
    ({ index }, nextValue) => addEntry(index, nextValue),
  );

  const remainingForNormal = Math.max(0, maxJsonBytes - usedBytes);
  // Keep every element with water-filling when all entries can plausibly fit; otherwise pack prefix + summary.
  const canKeepAllNormal =
    normalIndices.length > 0 && remainingForNormal >= normalIndices.length * 4;

  if (canKeepAllNormal) {
    const sortedNormal = [...normalIndices].sort(
      (left, right) => entrySizes[left]! - entrySizes[right]!,
    );
    let remainingCount = sortedNormal.length;
    for (const index of sortedNormal) {
      const comma = keptCount > 0 ? 1 : 0;
      const available = maxJsonBytes - usedBytes - comma;
      if (available < 2) {
        droppedCount += 1;
        remainingCount -= 1;
        continue;
      }
      const share = Math.max(2, Math.floor(available / remainingCount));
      const entry = value[index];
      const nextValue =
        entrySizes[index]! <= share
          ? entry
          : capJsonNode(entry, share, EMPTY_PRESERVED_KEYS, depth + 1);
      const nextBytes = safeJsonBytes(nextValue) ?? 4;
      if (usedBytes + comma + nextBytes <= maxJsonBytes) {
        addEntry(index, nextValue);
      } else {
        droppedCount += 1;
      }
      remainingCount -= 1;
    }
  } else {
    for (const index of normalIndices) {
      const comma = keptCount > 0 ? 1 : 0;
      const remaining = maxJsonBytes - usedBytes - comma - ARRAY_NOTE_RESERVE_BYTES;
      if (remaining < 4) {
        droppedCount += 1;
        continue;
      }
      const entry = value[index];
      const nextValue =
        entrySizes[index]! <= remaining
          ? entry
          : remaining >= 64
            ? capJsonNode(entry, remaining, EMPTY_PRESERVED_KEYS, depth + 1)
            : undefined;
      if (nextValue === undefined) {
        droppedCount += 1;
        continue;
      }
      const nextBytes = safeJsonBytes(nextValue) ?? 4;
      if (usedBytes + comma + nextBytes + ARRAY_NOTE_RESERVE_BYTES <= maxJsonBytes) {
        addEntry(index, nextValue);
      } else {
        droppedCount += 1;
      }
    }
  }

  const ordered: Array<unknown> = [];
  for (let index = 0; index < totalCount; index += 1) {
    if (results.has(index)) {
      ordered.push(results.get(index));
    }
  }
  if (droppedCount > 0) {
    const note = `[… ${droppedCount} item${droppedCount === 1 ? "" : "s"} truncated for storage]`;
    const noteBytes = utf8ByteLength(JSON.stringify(note)) + (ordered.length > 0 ? 1 : 0);
    if (usedBytes + noteBytes <= maxJsonBytes) {
      ordered.push(note);
    }
  }
  return ordered;
}

function capObjectNode(
  record: UnknownRecord,
  maxJsonBytes: number,
  preservedKeys: ReadonlySet<string>,
  depth: number,
): UnknownRecord {
  interface EntryInfo extends PreservedEntry {
    readonly key: string;
  }

  const order: Array<string> = [];
  const directPreserved: Array<EntryInfo> = [];
  const nestedPreserved: Array<EntryInfo> = [];
  const normalEntries: Array<EntryInfo> = [];

  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entryValue = record[key];
    if (entryValue === undefined) continue;
    order.push(key);
    const info: EntryInfo = {
      key,
      value: entryValue,
      headerBytes: utf8ByteLength(JSON.stringify(key)) + 1,
      valueBytes: safeJsonBytes(entryValue) ?? 4,
    };
    if (preservedKeys.has(key)) {
      directPreserved.push(info);
    } else if (containsPreservedKey(entryValue, preservedKeys, depth + 1)) {
      nestedPreserved.push(info);
    } else {
      normalEntries.push(info);
    }
  }

  const kept = new Map<string, unknown>();
  let usedBytes = 2; // {}
  let keptCount = 0;
  const store = (info: EntryInfo, nextValue: unknown, nextValueBytes?: number) => {
    const comma = keptCount > 0 ? 1 : 0;
    const valBytes = nextValueBytes ?? safeJsonBytes(nextValue) ?? 4;
    usedBytes += comma + info.headerBytes + valBytes;
    keptCount += 1;
    kept.set(info.key, nextValue);
  };

  // Direct preserved keys keep reference metadata first (htmlRender, viewedImagePath),
  // and bound sentMessage (or any oversized preserved value) so total output never exceeds maxJsonBytes.
  const sortedDirectPreserved = [...directPreserved].sort((left, right) => {
    const leftPriority = left.key === "sentMessage" ? 1 : 0;
    const rightPriority = right.key === "sentMessage" ? 1 : 0;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return left.headerBytes + left.valueBytes - (right.headerBytes + right.valueBytes);
  });
  let remainingDirect = sortedDirectPreserved.length;
  for (const info of sortedDirectPreserved) {
    const comma = keptCount > 0 ? 1 : 0;
    const available = maxJsonBytes - usedBytes - comma - info.headerBytes;
    if (available < 2) {
      remainingDirect -= 1;
      continue;
    }
    const perKeyReserve = Math.max(0, remainingDirect - 1) * 32;
    const fairBudget = Math.max(2, available - perKeyReserve);
    const valueBudget =
      info.key === "sentMessage"
        ? Math.min(fairBudget, STORAGE_CAP_SENT_MESSAGE_BYTES)
        : fairBudget;
    const nextValue =
      info.valueBytes <= valueBudget
        ? info.value
        : capJsonNode(info.value, valueBudget, EMPTY_PRESERVED_KEYS, depth + 1);
    const nextValueBytes = safeJsonBytes(nextValue) ?? 4;
    if (usedBytes + comma + info.headerBytes + nextValueBytes <= maxJsonBytes) {
      store(info, nextValue, nextValueBytes);
    } else {
      const tightBudget = maxJsonBytes - usedBytes - comma - info.headerBytes;
      if (tightBudget >= 2) {
        const tighterValue = capJsonNode(info.value, tightBudget, EMPTY_PRESERVED_KEYS, depth + 1);
        const tighterBytes = safeJsonBytes(tighterValue) ?? 4;
        if (usedBytes + comma + info.headerBytes + tighterBytes <= maxJsonBytes) {
          store(info, tighterValue, tighterBytes);
        }
      }
    }
    remainingDirect -= 1;
  }

  fitPreservedEntries(
    nestedPreserved,
    () => maxJsonBytes - usedBytes - (keptCount > 0 ? 1 : 0),
    preservedKeys,
    depth,
    store,
  );

  if (normalEntries.length > 0) {
    const sortedNormal = [...normalEntries].sort(
      (left, right) => left.headerBytes + left.valueBytes - (right.headerBytes + right.valueBytes),
    );
    let remainingCount = sortedNormal.length;

    for (const info of sortedNormal) {
      const comma = keptCount > 0 ? 1 : 0;
      const entryMinBytes = comma + info.headerBytes + 2;
      const available = maxJsonBytes - usedBytes;
      if (available < entryMinBytes) {
        remainingCount -= 1;
        continue;
      }
      const share = Math.max(entryMinBytes, Math.floor(available / Math.max(1, remainingCount)));
      const valueBudget = Math.max(2, share - comma - info.headerBytes);
      const nextValue =
        info.valueBytes <= valueBudget
          ? info.value
          : capJsonNode(info.value, valueBudget, EMPTY_PRESERVED_KEYS, depth + 1);
      const nextValueBytes = safeJsonBytes(nextValue) ?? 4;
      if (usedBytes + comma + info.headerBytes + nextValueBytes <= maxJsonBytes) {
        store(info, nextValue, nextValueBytes);
      } else {
        const tightBudget = maxJsonBytes - usedBytes - comma - info.headerBytes;
        if (tightBudget >= 2) {
          const tighterValue = capJsonNode(
            info.value,
            tightBudget,
            EMPTY_PRESERVED_KEYS,
            depth + 1,
          );
          const tighterBytes = safeJsonBytes(tighterValue) ?? 4;
          if (usedBytes + comma + info.headerBytes + tighterBytes <= maxJsonBytes) {
            store(info, tighterValue, tighterBytes);
          }
        }
      }
      remainingCount -= 1;
    }
  }

  const result: UnknownRecord = {};
  for (const key of order) {
    if (kept.has(key)) {
      result[key] = kept.get(key);
    }
  }
  return result;
}

function capJsonNode(
  value: unknown,
  maxJsonBytes: number,
  preservedKeys: ReadonlySet<string>,
  depth: number,
): unknown {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    // JSON escapes a UTF-16 unit to at most six bytes.
    if (value.length * 6 + 2 <= maxJsonBytes) return value;
    if (utf8ByteLength(JSON.stringify(value)) <= maxJsonBytes) return value;
    if (preservedKeys.size > 0 && depth < MAX_STRUCTURED_DEPTH) {
      return capJsonStringPreservingKeys(value, maxJsonBytes, preservedKeys, depth);
    }
    return truncateStringForJsonBudget(value, maxJsonBytes);
  }
  if (typeof value !== "object") {
    return truncateStringForJsonBudget(String(value), maxJsonBytes);
  }
  const currentBytes = safeJsonBytes(value);
  if (currentBytes === undefined) {
    return truncateStringForJsonBudget("Unserializable tool value", maxJsonBytes);
  }
  if (currentBytes <= maxJsonBytes) return value;
  const image = withoutInlineImage(value);
  if (image !== value) return capJsonNode(image, maxJsonBytes, preservedKeys, depth);
  if (depth >= MAX_STRUCTURED_DEPTH) {
    if (isPlainRecord(value) && preservedKeys.size > 0) {
      const preservedOnly: UnknownRecord = {};
      for (const key of preservedKeys) {
        if (Object.hasOwn(value, key) && value[key] !== undefined) {
          preservedOnly[key] = value[key];
        }
      }
      if (Object.keys(preservedOnly).length > 0) {
        const preservedBytes = safeJsonBytes(preservedOnly);
        if (preservedBytes !== undefined && preservedBytes <= maxJsonBytes) {
          return preservedOnly;
        }
      }
    }
    return truncateStringForJsonBudget(JSON.stringify(value) ?? "", maxJsonBytes);
  }
  if (Array.isArray(value)) {
    return capArrayNode(value, maxJsonBytes, preservedKeys, depth);
  }
  return capObjectNode(value as UnknownRecord, maxJsonBytes, preservedKeys, depth);
}

function withoutInlineImage(value: unknown): unknown {
  if (!isPlainRecord(value) || readToolOutputImage(value)?.data === undefined) return value;
  const { data: _data, source, ...block } = value;
  if (isPlainRecord(source)) {
    const { data: _sourceData, ...metadata } = source;
    return { ...block, source: metadata, imageUnavailable: true };
  }
  return { ...block, imageUnavailable: true };
}

/** Cap a dynamic_tool input payload to maxBytes. */
export function capDynamicToolInput(input: unknown, maxBytes: number): unknown {
  return capJsonNode(input, maxBytes, EMPTY_PRESERVED_KEYS, 0);
}

/** Cap a dynamic_tool output while preserving reference metadata. */
export function capDynamicToolOutput(output: unknown, maxBytes: number): unknown {
  if (
    toolOutputImages(output).some((image) => image.data !== undefined) &&
    (safeJsonBytes(output) ?? Infinity) > maxBytes
  ) {
    // Asset URLs address images by index; an omitted block must never expose a later image.
    output = Array.isArray(output)
      ? output.map(withoutInlineImage)
      : isPlainRecord(output) && Array.isArray(output.content)
        ? { ...output, content: output.content.map(withoutInlineImage) }
        : withoutInlineImage(output);
  }
  return capJsonNode(output, maxBytes, PRESERVED_DYNAMIC_TOOL_OUTPUT_KEYS, 0);
}

/** Bound turn-item payloads before writing to SQLite while keeping essential structured tool references intact. */
export function capTurnItemForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      const input = truncateUtf8Head(item.input, STORAGE_CAP_COMMAND_INPUT_BYTES);
      const output =
        item.output === undefined
          ? undefined
          : truncateUtf8Tail(item.output, STORAGE_CAP_COMMAND_OUTPUT_BYTES);
      if (input === item.input && output === item.output) return item;
      return {
        ...item,
        input,
        ...(output === undefined ? {} : { output }),
      };
    }
    case "dynamic_tool": {
      const input = capDynamicToolInput(item.input, STORAGE_CAP_DYNAMIC_TOOL_INPUT_BYTES);
      const output =
        item.output === undefined
          ? undefined
          : capDynamicToolOutput(item.output, STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES);
      if (input === item.input && output === item.output) return item;
      return {
        ...item,
        input,
        ...(output === undefined ? {} : { output }),
      };
    }
    case "subagent": {
      const prompt = truncateUtf8Head(item.prompt, STORAGE_CAP_SUBAGENT_PROMPT_BYTES);
      const progress =
        item.progress === undefined
          ? undefined
          : truncateUtf8Head(item.progress, STORAGE_CAP_SUBAGENT_PROGRESS_BYTES);
      const result =
        item.result === null
          ? null
          : truncateUtf8Head(item.result, STORAGE_CAP_SUBAGENT_RESULT_BYTES);
      if (prompt === item.prompt && progress === item.progress && result === item.result) {
        return item;
      }
      return {
        ...item,
        prompt,
        ...(progress === undefined ? {} : { progress }),
        result,
      };
    }
    // Listed one by one so a new item type must decide whether its body needs a cap here.
    // file_change diffs are bounded by boundFileChangeForStorage; the rest are model or user text.
    case "file_change":
    case "user_message":
    case "assistant_message":
    case "notification":
    case "reasoning":
    case "proposed_plan":
    case "todo_list":
    case "file_search":
    case "web_search":
    case "user_input_request":
    case "secret_request":
    case "link_request":
    case "feedback_request":
    case "approval_request":
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
    case "error":
    case "compaction":
    case "handoff":
    case "fork":
    case "thread_created":
      return item;
  }
}

/** Bound subagent prompt, progress, and result fields before persisting to SQLite. */
export function capSubagentForStorage(subagent: OrchestrationV2Subagent): OrchestrationV2Subagent {
  const prompt = truncateUtf8Head(subagent.prompt, STORAGE_CAP_SUBAGENT_PROMPT_BYTES);
  const progress =
    subagent.progress === undefined
      ? undefined
      : truncateUtf8Head(subagent.progress, STORAGE_CAP_SUBAGENT_PROGRESS_BYTES);
  const result =
    subagent.result === null
      ? null
      : truncateUtf8Head(subagent.result, STORAGE_CAP_SUBAGENT_RESULT_BYTES);
  if (prompt === subagent.prompt && progress === subagent.progress && result === subagent.result) {
    return subagent;
  }
  return {
    ...subagent,
    prompt,
    ...(progress === undefined ? {} : { progress }),
    result,
  };
}

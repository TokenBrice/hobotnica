import type { OrchestrationV2TurnItem } from "@hobotnica/contracts";

const IMAGE_MIME_KEYS = ["mimeType", "mime_type", "media_type", "type"] as const;
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64", "image_base64"]);
const MAX_DEPTH = 32;
const STANDARD_BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;
const URLSAFE_BASE64_BODY = /^[A-Za-z0-9_-]+={0,2}$/;
const IMAGE_DATA_URL_EXACT =
  /^data:(image\/[A-Za-z0-9.+-]+)(?:;[^,;]*)*;base64,([A-Za-z0-9+/_-]+={0,2})$/i;
const IMAGE_DATA_URL_INLINE =
  /data:(image\/[A-Za-z0-9.+-]+)(?:;[^,;\s"'`<>)]*)*;base64,([A-Za-z0-9+/_-]+={0,2})/gi;
const JSON_IMAGE_HINT = /image\/|base64|"image"|"image_base64"/i;

type UnknownRecord = Record<string, unknown>;

function hasImageMime(record: UnknownRecord): boolean {
  return IMAGE_MIME_KEYS.some((key) => {
    const mime = record[key];
    return typeof mime === "string" && mime.toLowerCase().startsWith("image/");
  });
}

function isImageBody(record: UnknownRecord, key: string | undefined): boolean {
  if (record.type === "image" || key === "image") return true;
  if (!hasImageMime(record)) return false;
  return (
    record.type === undefined ||
    record.type === "base64" ||
    (typeof record.type === "string" && record.type.toLowerCase().startsWith("image/"))
  );
}

function isBase64Body(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 4) return false;
  if (value.length % 4 === 0 && STANDARD_BASE64_CHARS.test(value)) return true;
  // URL-safe base64 (uses '-' or '_' or unpadded): require non-slug shape so short kebab-case IDs
  // like "asset-id-42" are preserved while real URL-safe base64 payloads are stripped.
  return (
    value.length >= 16 &&
    value.length % 4 !== 1 &&
    URLSAFE_BASE64_BODY.test(value) &&
    (/[A-Z_]/.test(value) || value.endsWith("="))
  );
}

function parseImageDataUrl(
  value: unknown,
): { readonly mimeType: string; readonly encodedBody: string } | null {
  if (typeof value !== "string") return null;
  const match = IMAGE_DATA_URL_EXACT.exec(value);
  if (match === null) return null;
  return {
    mimeType: match[1]!.toLowerCase(),
    encodedBody: match[2]!,
  };
}

function base64DecodedLength(encoded: string): number {
  let length = encoded.length;
  while (length > 0 && encoded.charCodeAt(length - 1) === 0x3d) {
    length -= 1;
  }
  return Math.floor((length * 3) / 4);
}

function stripString(value: string, depth: number): string {
  // Parse JSON-stringified tool outputs or text blocks containing image payloads before capping.
  if (depth < MAX_DEPTH) {
    const trimmed = value.trimStart();
    if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && JSON_IMAGE_HINT.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === "object" && parsed !== null) {
          const stripped = strip(parsed, undefined, depth + 1);
          if (stripped !== parsed) {
            const reserialized = JSON.stringify(stripped);
            if (reserialized !== undefined) {
              return reserialized;
            }
          }
        }
      } catch {
        // Not valid JSON; fall through to inline data-URL stripping.
      }
    }
  }
  if (!/data:image\//i.test(value)) {
    return value;
  }
  IMAGE_DATA_URL_INLINE.lastIndex = 0;
  if (!IMAGE_DATA_URL_INLINE.test(value)) {
    return value;
  }
  IMAGE_DATA_URL_INLINE.lastIndex = 0;
  return value.replace(
    IMAGE_DATA_URL_INLINE,
    (_match, mime: string, body: string) =>
      `[omitted ${mime.toLowerCase()} base64 (${base64DecodedLength(body)} bytes)]`,
  );
}

function strip(value: unknown, key: string | undefined, depth: number): unknown {
  if (depth > MAX_DEPTH) {
    return value;
  }
  if (typeof value === "string") {
    return stripString(value, depth);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const stripped = strip(entry, undefined, depth + 1);
      if (stripped !== entry) {
        next ??= value.slice();
        next[index] = stripped;
      }
    }
    return next ?? value;
  }
  const record = value as UnknownRecord;
  const imageBody = isImageBody(record, key);
  let next: UnknownRecord | undefined;
  let removedBytes: number | undefined;
  let inferredMimeType: string | undefined;

  for (const entryKey in record) {
    if (!Object.hasOwn(record, entryKey)) continue;
    const entry = record[entryKey];
    const isRecognizedBodyField =
      (imageBody && IMAGE_BODY_KEYS.has(entryKey)) || entryKey === "image_base64";
    if (isRecognizedBodyField) {
      const dataUrl = parseImageDataUrl(entry);
      if (dataUrl !== null) {
        next ??= { ...record };
        delete next[entryKey];
        removedBytes = base64DecodedLength(dataUrl.encodedBody);
        inferredMimeType ??= dataUrl.mimeType;
        continue;
      }
      if (isBase64Body(entry)) {
        next ??= { ...record };
        delete next[entryKey];
        removedBytes = base64DecodedLength(entry);
        continue;
      }
    }
    const stripped = strip(entry, entryKey, depth + 1);
    if (stripped !== entry) {
      next ??= { ...record };
      next[entryKey] = stripped;
    }
  }
  if (next !== undefined && removedBytes !== undefined) {
    if (inferredMimeType !== undefined && !hasImageMime(record)) {
      next.mimeType = inferredMimeType;
    }
    next.sizeBytes = removedBytes;
  }
  return next ?? record;
}

/** Strip every inline base64 image body (including data URLs and JSON-stringified outputs) while keeping metadata and viewedImagePath references. */
export function stripUnservedToolOutputImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool" || item.output === undefined || item.output === null) {
    return item;
  }
  const output = strip(item.output, undefined, 0);
  return output === item.output ? item : { ...item, output };
}

import * as Effect from "effect/Effect";

import {
  mediaFileRevision,
  readMediaFileBytes,
  statMediaFile,
  type OpenMediaFile,
} from "./MediaFile.ts";

export const markdownMediaMimeType = Effect.fn("MarkdownMedia.mimeType")(function* (
  file: OpenMediaFile,
  extension: string,
) {
  if (file.info.nlink !== 1n) return null;
  const bytes = Buffer.from(yield* readMediaFileBytes(file.path, file, 4096));
  const at = (offset: number, text: string) =>
    bytes.subarray(offset, offset + text.length).toString("latin1") === text;
  const info = yield* statMediaFile(file.path, file);
  if (info.nlink !== 1n || mediaFileRevision(info) !== mediaFileRevision(file.info)) return null;

  switch (extension) {
    case ".png":
      return at(0, "\x89PNG\r\n\x1a\n") && at(12, "IHDR") ? "image/png" : null;
    case ".jpg":
    case ".jpeg":
      return at(0, "\xff\xd8\xff") ? "image/jpeg" : null;
    case ".gif":
      return at(0, "GIF87a") || at(0, "GIF89a") ? "image/gif" : null;
    case ".webp":
      return at(0, "RIFF") && at(8, "WEBP") && /^VP8[ LX]$/.test(bytes.toString("latin1", 12, 16))
        ? "image/webp"
        : null;
    case ".wav":
      return at(0, "RIFF") && at(8, "WAVE") ? "audio/wav" : null;
    case ".mp4":
    case ".m4a": {
      if (bytes.length < 16 || !at(4, "ftyp")) return null;
      const end = bytes.readUInt32BE(0);
      if (end < 16 || end > bytes.length || end % 4 !== 0) return null;
      const brand = bytes.toString("latin1", 8, 12);
      const compatible = bytes.toString("latin1", 16, end).match(/.{4}/gs) ?? [];
      if ([brand, ...compatible].some((value) => value === "M4A " || value === "M4B ")) {
        return extension === ".m4a" ? "audio/mp4" : null;
      }
      return extension === ".mp4" &&
        [brand, ...compatible].some((value) => /^(?:iso[m2-9]|mp4[12]|avc1|dash|M4V )$/.test(value))
        ? "video/mp4"
        : null;
    }
    case ".webm": {
      if (!at(0, "\x1a\x45\xdf\xa3") || bytes.length < 6) return null;
      const first = bytes[4]!;
      const length = Math.clz32(first) - 23;
      if (length < 1 || length > 4 || bytes.length < 5 + length) return null;
      const size = bytes.readUIntBE(4, length) & (2 ** (7 * length) - 1);
      const end = 4 + length + size;
      return end <= bytes.length &&
        bytes.subarray(4 + length, end).includes(Buffer.from("\x42\x82\x84webm", "latin1"))
        ? "video/webm"
        : null;
    }
    case ".mp3": {
      const [, b, c] = bytes;
      const frame =
        bytes.length >= 4 &&
        bytes[0] === 0xff &&
        b !== undefined &&
        c !== undefined &&
        (b & 0xe0) === 0xe0 &&
        (b & 0x18) !== 0x08 &&
        (b & 0x06) === 0x02 &&
        (c & 0xf0) !== 0 &&
        (c & 0xf0) !== 0xf0 &&
        (c & 0x0c) !== 0x0c;
      const id3 =
        at(0, "ID3") &&
        bytes.length >= 10 &&
        [2, 3, 4].includes(bytes[3]!) &&
        bytes.subarray(6, 10).every((byte) => byte < 128);
      return frame || id3 ? "audio/mpeg" : null;
    }
    case ".ogg": {
      if (!at(0, "OggS\0\x02") || bytes.length < 28) return null;
      const packet = 27 + bytes[26]!;
      return at(packet, "\x01vorbis") ||
        at(packet, "OpusHead") ||
        at(packet, "\x7fFLAC") ||
        at(packet, "Speex   ")
        ? "audio/ogg"
        : null;
    }
    default:
      return null;
  }
});

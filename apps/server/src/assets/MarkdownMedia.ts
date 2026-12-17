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
    default:
      return null;
  }
});

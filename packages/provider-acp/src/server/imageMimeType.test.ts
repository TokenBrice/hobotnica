import { assert, it } from "@effect/vitest";

import { imageMimeTypeFromBytes } from "./imageMimeType.ts";

const ascii = (text: string) => Uint8Array.from(Buffer.from(text, "latin1"));

it.each([
  ["image/png", ascii("\x89PNG\r\n\x1a\nrest")],
  ["image/jpeg", ascii("\xff\xd8\xff\xe0rest")],
  ["image/gif", ascii("GIF87arest")],
  ["image/gif", ascii("GIF89arest")],
  ["image/webp", ascii("RIFF\x01\x02\x03\x04WEBPrest")],
  [null, ascii("RIFF\x01\x02\x03\x04WAVEfmt ")],
  [null, ascii("\x89PNG")],
  [null, ascii("<svg/>")],
  [null, new Uint8Array()],
] as const)("reads %s from an image's first bytes", (expected, bytes) => {
  assert.equal(imageMimeTypeFromBytes(bytes), expected);
});

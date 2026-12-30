import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

const KNOWN_TAGS = { cmap: 0, hmtx: 3, glyf: 10, loca: 11, custom: 63 };

/** Reads the BMP cmap of a WOFF2 file; `cmap` is never transformed, so Brotli is the only decoder. */
function woff2Codepoints(file: string): ReadonlySet<number> {
  const font = NodeFS.readFileSync(NodePath.join(import.meta.dirname, file));
  let cursor = 48;
  const readBase128 = () => {
    let value = 0;
    let byte: number;
    do {
      byte = font.readUInt8(cursor);
      cursor += 1;
      value = value * 128 + (byte & 0x7f);
    } while (byte & 0x80);
    return value;
  };
  let offset = 0;
  let cmapOffset = -1;
  for (let table = 0; table < font.readUInt16BE(12); table += 1) {
    const flags = font.readUInt8(cursor);
    cursor += 1;
    const tag = flags & 0x3f;
    if (tag === KNOWN_TAGS.custom) cursor += 4;
    const version = flags >> 6;
    const nullTransform = tag === KNOWN_TAGS.glyf || tag === KNOWN_TAGS.loca ? 3 : 0;
    const originalLength = readBase128();
    const storedLength = version === nullTransform ? originalLength : readBase128();
    if (tag === KNOWN_TAGS.cmap) cmapOffset = offset;
    offset += storedLength;
  }
  const tables = NodeZlib.brotliDecompressSync(
    font.subarray(cursor, cursor + font.readUInt32BE(20)),
  );
  const cmap = tables.subarray(cmapOffset);
  const codepoints = new Set<number>();
  for (let index = 0; index < cmap.readUInt16BE(2); index += 1) {
    const subtable = cmap.subarray(cmap.readUInt32BE(4 + index * 8 + 4));
    if (subtable.readUInt16BE(0) !== 4) continue;
    const segments = subtable.readUInt16BE(6);
    for (let segment = 0; segment < segments; segment += 2) {
      const end = subtable.readUInt16BE(14 + segment);
      const start = subtable.readUInt16BE(16 + segments + segment);
      for (let code = start; code <= end && code < 0xffff; code += 1) codepoints.add(code);
    }
  }
  return codepoints;
}

const missing = (file: string, text: string) => {
  const covered = woff2Codepoints(file);
  return [...text].filter((character) => !covered.has(character.codePointAt(0)!));
};

describe("bundled Inter subsets", () => {
  it.each(["inter-var-latin.woff2", "inter-var-italic-latin.woff2"])(
    "%s draws Serbian Latin and Central European letters without a fallback font",
    (file) => {
      expect(missing(file, "ČčĆćĐđŠšŽžŁłØøßŐőŘřĞğ")).toEqual([]);
    },
  );

  it("keeps every Serbian Cyrillic letter in the upright Cyrillic subset", () => {
    const alphabet = "абвгдђежзијклљмнњопрстћуфхцчџш";
    expect(missing("inter-var-cyrillic.woff2", alphabet + alphabet.toUpperCase())).toEqual([]);
  });

  it("declares Latin Extended-A for every bundled Latin face", () => {
    const css = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../../styles/tokens.css"),
      "utf8",
    );
    const latinFaces = css
      .match(/@font-face\s*\{[^}]*\}/gu)!
      .filter((face) => face.includes("-latin.woff2"));
    expect(latinFaces).toHaveLength(4);
    for (const face of latinFaces) expect(face).toMatch(/unicode-range:\s*U\+0000-017F,/u);
  });
});

// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit test reads the shipped favicon.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  CREST_DISC,
  GLYPH_ARMS,
  HOBOTNICA_GLYPH,
  glyphCellBox,
  type GlyphCellKind,
} from "./hobotnicaGlyph.ts";

const FAVICON = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../../../public/favicon.svg"),
  "utf8",
);

/* The favicon's octopus is a 3.2 px lattice of 2.72 px cells starting at (14.64, 16.74). */
const ARM_FILLS = ["#E0835A", "#C084FC", "#E4E5E8", "#38BDF8", "#4CC98F"];
const KIND_BY_FILL: Readonly<Record<string, GlyphCellKind>> = {
  "#DDD6FE": "crown",
  "#A78BFA": "rim",
  "#131728": "dome",
  "#EAEBED": "eye",
};

function faviconCells() {
  const cell =
    /<rect x="([\d.]+)" y="([\d.]+)" width="2\.72" height="2\.72" rx="0\.68" fill="(#[0-9A-F]{6})"/gu;
  return [...FAVICON.matchAll(cell)].map(([, x, y, fill]) => {
    const col = Math.round((Number(x) - 14.64) / 3.2);
    const row = Math.round((Number(y) - 16.74) / 3.2);
    const head = row <= 5;
    const kind: GlyphCellKind =
      KIND_BY_FILL[fill!] ?? (head && fill === "#38BDF8" ? "cursor" : "arm");
    return { col, row, kind, arm: kind === "arm" ? ARM_FILLS.indexOf(fill!) : null };
  });
}

const key = (cell: { col: number; row: number; kind: string; arm: number | null }) =>
  `${cell.row}:${cell.col}:${cell.kind}:${cell.arm ?? "-"}`;

describe("HOBOTNICA_GLYPH", () => {
  it("is the favicon's pixel octopus, cell for cell, with the > _ prompt for eyes", () => {
    const favicon = faviconCells();
    expect(favicon).toHaveLength(64);
    expect(HOBOTNICA_GLYPH.map(key).toSorted()).toEqual(favicon.map(key).toSorted());
    const prompt = (kind: GlyphCellKind) =>
      HOBOTNICA_GLYPH.filter((cell) => cell.kind === kind).map(({ col, row }) => [col, row]);
    expect(prompt("eye")).toEqual([
      [3, 2],
      [4, 3],
      [3, 4],
    ]);
    expect(prompt("cursor")).toEqual([
      [6, 4],
      [7, 4],
      [8, 4],
    ]);
  });

  it("hangs every arm from the mantle as one connected chain of segments", () => {
    expect(GLYPH_ARMS).toHaveLength(5);
    for (const arm of GLYPH_ARMS) {
      expect(arm[0]!.row).toBe(5);
      for (let index = 1; index < arm.length; index += 1) {
        expect(arm[index]!.row - arm[index - 1]!.row).toBe(1);
        expect(Math.abs(arm[index]!.col - arm[index - 1]!.col)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("keeps every cell inside the crest disc, clear of its segmented rim", () => {
    for (const cell of HOBOTNICA_GLYPH) {
      const { x, y, size } = glyphCellBox(cell);
      for (const [cx, cy] of [
        [x, y],
        [x + size, y],
        [x, y + size],
        [x + size, y + size],
      ] as const) {
        expect(Math.hypot(cx - CREST_DISC.cx, cy - CREST_DISC.cy)).toBeLessThan(CREST_DISC.r - 6);
      }
    }
  });
});

/* The pixel octopus of public/favicon.svg, one character per lattice cell. The canvas crest and its
 * SVG fallback both draw from this table, so neither can drift from the shipped logo.
 *   ^ crown   # mantle rim   o dark dome   > prompt chevron   _ cursor   1-5 arms, left to right */
const ROWS = [
  "...^^^^^...",
  "..#ooooo#..",
  ".#o>ooooo#.",
  ".#oo>oooo#.",
  ".#o>oo___#.",
  "..#######..",
  ".1.2.3.4.5.",
  "1..2.3.4..5",
  "1.2..3..4.5",
  "..2..3..4..",
] as const;

export const GLYPH_COLUMNS = 11;
export const GLYPH_ROWS = ROWS.length;

export type GlyphCellKind = "crown" | "rim" | "dome" | "eye" | "cursor" | "arm";

export interface GlyphCell {
  readonly col: number;
  readonly row: number;
  readonly kind: GlyphCellKind;
  /** Arm index from the left, 0 to 4; null off the arms. */
  readonly arm: number | null;
  /** Segment index from the mantle outward; null off the arms. */
  readonly segment: number | null;
}

const KIND_BY_CODE: Readonly<Record<string, GlyphCellKind>> = {
  "^": "crown",
  "#": "rim",
  o: "dome",
  ">": "eye",
  _: "cursor",
};

export const HOBOTNICA_GLYPH: ReadonlyArray<GlyphCell> = (() => {
  const segments = [0, 0, 0, 0, 0];
  return ROWS.flatMap((line, row) =>
    [...line].flatMap((code, col): GlyphCell[] => {
      if (code === ".") return [];
      const kind = KIND_BY_CODE[code];
      if (kind !== undefined) return [{ col, row, kind, arm: null, segment: null }];
      const arm = Number(code) - 1;
      const segment = segments[arm]!;
      segments[arm] = segment + 1;
      return [{ col, row, kind: "arm", arm, segment }];
    }),
  );
})();

/* Crest-space geometry shared by canvas and SVG: the glyph sits on the dark crest disc. */
export const CREST_DISC = { cx: 0, cy: -8, r: 76 } as const;
const CREST_PITCH = 10.3;
const CREST_CELL = 8.8;
/** Arms taper toward the tips so the projection reads with depth; the lattice stays the logo's. */
const ARM_TAPER = 0.06;

export interface GlyphCellBox {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly radius: number;
}

export function glyphCellCenter(col: number, row: number): { x: number; y: number } {
  return {
    x: (col - (GLYPH_COLUMNS - 1) / 2) * CREST_PITCH,
    y: CREST_DISC.cy + (row - (GLYPH_ROWS - 1) / 2) * CREST_PITCH,
  };
}

/** Top-left corner, edge length and corner radius of a cell, in crest units. */
export function glyphCellBox(cell: GlyphCell): GlyphCellBox {
  const center = glyphCellCenter(cell.col, cell.row);
  const size = CREST_CELL * (1 - ARM_TAPER * (cell.segment ?? 0));
  return { x: center.x - size / 2, y: center.y - size / 2, size, radius: size * 0.24 };
}

/** Each arm's cells from the mantle outward, led by the rim cell it hangs from. */
export const GLYPH_ARMS: ReadonlyArray<
  ReadonlyArray<{ readonly col: number; readonly row: number }>
> = (() => {
  const roots = [2, 3, 5, 7, 8];
  return roots.map((rootCol, arm) => [
    { col: rootCol, row: 5 },
    ...HOBOTNICA_GLYPH.filter((cell) => cell.arm === arm).map(({ col, row }) => ({ col, row })),
  ]);
})();

/** The chevron's three cells in stroke order, and the cursor's two ends. */
export const GLYPH_PROMPT = {
  chevron: HOBOTNICA_GLYPH.filter((cell) => cell.kind === "eye").map(({ col, row }) => ({
    col,
    row,
  })),
  cursor: HOBOTNICA_GLYPH.filter((cell) => cell.kind === "cursor"),
} as const;

/** Alpha for an arm segment: tips fade like the far end of a projection. */
export function glyphArmAlpha(segment: number): number {
  return 0.94 - segment * 0.1;
}

/* The pixel octopus of public/favicon.svg, one character per lattice cell.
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

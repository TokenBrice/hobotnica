export type DiffLineKind = "add" | "del" | "context" | "hunk" | "meta";

export interface ParsedDiffLine {
  readonly key: string;
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly prefix: string;
  readonly text: string;
}

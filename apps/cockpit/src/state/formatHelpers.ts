/** Pure formatting helpers shared by lazy cockpit views (kept out of entry-chunk `valueHelpers.ts`). */

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function splitPathParts(displayPath: string): {
  readonly dir: string;
  readonly base: string;
} {
  const lastSep = Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\"));
  if (lastSep === -1) return { dir: "", base: displayPath };
  return {
    dir: displayPath.slice(0, lastSep + 1),
    base: displayPath.slice(lastSep + 1),
  };
}

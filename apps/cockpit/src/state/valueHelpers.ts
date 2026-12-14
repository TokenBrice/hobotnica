/** Trimmed text, or null when absent or blank. */
export function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Single-line preview capped at `maxChars`, ending with an ellipsis when cut. */
export function truncatePreview(text: string | null | undefined, maxChars: number): string | null {
  const cleaned = nonEmptyString(text);
  if (cleaned === null) return null;
  const singleLine = cleaned.replace(/\s+/gu, " ");
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Chronological when both parse; lexical otherwise so the order stays total. */
export function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeWorkingPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
}

import { formatElapsedDuration } from "./elapsedTimer.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveProviderVisualMeta } from "./providerOptions.ts";

export type CouncilVerdictKind = "block" | "approve" | "changes" | "warning" | "neutral";

export interface CouncilVerdictSummary {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
}

export interface MarkdownHeadingAnchor {
  readonly id: string;
  readonly normalizedKey: string;
  readonly text: string;
  readonly level: number;
}

const DIGEST_MAX_CHARS = 6_000;
const DIGEST_MAX_ITEMS_PER_SEVERITY = 5;
const DIGEST_ITEM_MAX_CHARS = 180;
const DIGEST_NON_REVIEW_EXCERPT_MAX_CHARS = 400;

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncatePreview(text: string | null | undefined, maxChars: number): string | null {
  const cleaned = nonEmptyString(text);
  if (cleaned === null) return null;
  const singleLine = cleaned.replace(/\s+/gu, " ");
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function updateFenceState(
  trimmedLine: string,
  current: FenceState | null,
): {
  readonly next: FenceState | null;
  readonly isFenceLine: boolean;
} {
  const first = trimmedLine[0];
  if (first !== "`" && first !== "~") {
    return { next: current, isFenceLine: false };
  }
  let run = 0;
  while (run < trimmedLine.length && trimmedLine[run] === first) {
    run += 1;
  }
  if (run < 3) {
    return { next: current, isFenceLine: false };
  }
  if (current === null) {
    return { next: { char: first, length: run }, isFenceLine: true };
  }
  if (
    current.char === first &&
    run >= current.length &&
    trimmedLine.slice(run).trim().length === 0
  ) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

function stripInlineMarkdown(raw: string): string {
  let text = raw.trim();
  // Replace markdown links `[label](url)` with `label` linearly.
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
  text = text.replace(/[*_`~]/gu, "");
  return text.replace(/\s+/gu, " ").trim();
}

function parseAtxHeading(line: string): { readonly level: number; readonly text: string } | null {
  let idx = 0;
  while (idx < line.length && idx < 3 && line[idx] === " ") {
    idx += 1;
  }
  let hashes = 0;
  while (idx + hashes < line.length && line[idx + hashes] === "#") {
    hashes += 1;
  }
  if (hashes < 1 || hashes > 4) return null;
  const afterHashes = line[idx + hashes];
  if (afterHashes !== " " && afterHashes !== "\t") return null;

  let body = line.slice(idx + hashes).trim();
  // Strip optional closing hashes preceded by whitespace.
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") {
    end -= 1;
  }
  if (end < body.length && (end === 0 || body[end - 1] === " " || body[end - 1] === "\t")) {
    body = body.slice(0, end).trim();
  }
  const cleanText = stripInlineMarkdown(body);
  return cleanText.length > 0 ? { level: hashes, text: cleanText } : null;
}

function normalizeHeadingKey(rawText: string): string {
  let normalized = stripInlineMarkdown(rawText).toLowerCase();
  // Strip leading numeric or section prefixes such as "1.", "2.1)", "3 -".
  normalized = normalized.replace(/^\d+(?:\.\d+)*[.):-]?\s+/u, "");
  // Strip trailing parenthetical/bracketed counts such as "(2)", "(0 items)", "[3]".
  normalized = normalized.replace(/\s*[([]\s*\d+[^)\]]*[)\]]\s*$/u, "");
  // Strip trailing colon/dash counts such as ": 2" or "— 3".
  normalized = normalized.replace(/\s*[:—–-]\s*\d+\s*$/u, "");
  // Keep alphanumeric + spaces.
  normalized = normalized
    .replace(/[^a-z0-9\s]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized;
}

function slugifyHeading(key: string): string {
  const slug = key.replace(/\s+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : "section";
}

function stemHeadingWord(word: string): string {
  if (word === "blockers" || word === "blocking" || word === "blocker") return "blocker";
  if (word === "majors" || word === "major") return "major";
  if (word === "minors" || word === "minor") return "minor";
  if (word === "nits" || word === "nit" || word === "nitpicks" || word === "nitpick") return "nit";
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function stemHeadingPhrase(normalized: string): ReadonlyArray<string> {
  if (normalized.length === 0) return [];
  return normalized.split(" ").filter(Boolean).map(stemHeadingWord);
}

export function extractMarkdownHeadings(
  markdown: string | null | undefined,
): ReadonlyArray<MarkdownHeadingAnchor> {
  if (!markdown || markdown.trim().length === 0) return [];
  const lines = markdown.split(/\r?\n/u);
  const anchors: MarkdownHeadingAnchor[] = [];
  const usedIds = new Map<string, number>();
  let fence: FenceState | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;

    const heading = parseAtxHeading(line);
    if (heading === null) continue;

    const normalizedKey = normalizeHeadingKey(heading.text);
    const baseId = slugifyHeading(normalizedKey);
    const count = (usedIds.get(baseId) ?? 0) + 1;
    usedIds.set(baseId, count);
    const id = count === 1 ? baseId : `${baseId}-${count}`;

    anchors.push({
      id,
      normalizedKey,
      text: heading.text,
      level: heading.level,
    });
  }

  return anchors;
}

export function findMatchingHeadingKey(
  headings: ReadonlyArray<MarkdownHeadingAnchor>,
  targetKey: string,
): string | null {
  const normalizedTarget = normalizeHeadingKey(targetKey);
  if (normalizedTarget.length === 0 || headings.length === 0) return null;

  // 1. Exact normalizedKey match.
  for (const heading of headings) {
    if (heading.normalizedKey === normalizedTarget) {
      return heading.normalizedKey;
    }
  }

  // 2. Prefix match on normalizedKey.
  for (const heading of headings) {
    if (
      heading.normalizedKey.length > 0 &&
      (heading.normalizedKey.startsWith(normalizedTarget) ||
        normalizedTarget.startsWith(heading.normalizedKey))
    ) {
      return heading.normalizedKey;
    }
  }

  // 3. Word-stem match (e.g. "blocker" <-> "blockers", "major" <-> "major findings").
  const targetStems = stemHeadingPhrase(normalizedTarget);
  if (targetStems.length === 0) return null;
  const targetPrimary = targetStems[0]!;

  for (const heading of headings) {
    const candidateStems = stemHeadingPhrase(heading.normalizedKey);
    if (candidateStems.length === 0) continue;
    if (candidateStems[0] === targetPrimary) {
      return heading.normalizedKey;
    }
    const shorter = targetStems.length <= candidateStems.length ? targetStems : candidateStems;
    const longerSet = new Set(
      targetStems.length <= candidateStems.length ? candidateStems : targetStems,
    );
    if (shorter.every((stem) => longerSet.has(stem))) {
      return heading.normalizedKey;
    }
  }

  return null;
}

type SeverityBucket = "blockers" | "majors" | "minors";

function classifySeverityHeading(normalizedHeading: string): SeverityBucket | null {
  if (normalizedHeading.length === 0) return null;
  const words = normalizedHeading.split(" ");
  if (
    words.includes("blocker") ||
    words.includes("blockers") ||
    words.includes("blocking") ||
    words.includes("critical") ||
    words.includes("p0")
  ) {
    return "blockers";
  }
  if (
    words.includes("major") ||
    words.includes("majors") ||
    words.includes("p1") ||
    normalizedHeading.includes("high priority")
  ) {
    return "majors";
  }
  if (
    words.includes("minor") ||
    words.includes("minors") ||
    words.includes("nit") ||
    words.includes("nits") ||
    words.includes("nitpick") ||
    words.includes("nitpicks") ||
    words.includes("p2") ||
    normalizedHeading.includes("low priority")
  ) {
    return "minors";
  }
  return null;
}

function extractExplicitHeadingCount(rawHeadingText: string): number | null {
  const parenMatch = /\((\d+)\)\s*$/u.exec(rawHeadingText.trim());
  if (parenMatch?.[1]) {
    const value = Number(parenMatch[1]);
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

function isNonePlaceholder(text: string): boolean {
  const cleaned = stripInlineMarkdown(text)
    .toLowerCase()
    .replace(/[.!;:]+$/u, "")
    .trim();
  if (cleaned.length === 0) return true;
  return (
    cleaned === "none" ||
    cleaned === "n/a" ||
    cleaned === "na" ||
    cleaned === "nil" ||
    cleaned === "-" ||
    cleaned === "0" ||
    cleaned.startsWith("no blocker") ||
    cleaned.startsWith("no major") ||
    cleaned.startsWith("no minor") ||
    cleaned.startsWith("no nit") ||
    cleaned.startsWith("no issue") ||
    cleaned.startsWith("no finding") ||
    cleaned.startsWith("nothing to")
  );
}

function parseTopLevelListItem(line: string): string | null {
  const indent = line.length - line.trimStart().length;
  if (indent > 2) return null;
  const trimmed = line.trimStart();
  if (trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("+ ")) {
    return trimmed.slice(2).trim();
  }
  const orderedMatch = /^\d+[.)]\s+(.+)$/u.exec(trimmed);
  return orderedMatch?.[1] ? orderedMatch[1].trim() : null;
}

function isTableSeparatorRow(trimmedLine: string): boolean {
  if (!trimmedLine.startsWith("|")) return false;
  const cells = trimmedLine
    .slice(1, trimmedLine.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell));
}

function parseTableRowText(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith("|") || isTableSeparatorRow(trimmedLine)) return null;
  const cells = trimmedLine
    .slice(1, trimmedLine.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => stripInlineMarkdown(cell))
    .filter((cell) => cell.length > 0);
  if (cells.length === 0) return null;
  return cells.join(": ");
}

function parseStandaloneBoldSectionHeader(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith("**")) return null;
  const closeIdx = trimmedLine.indexOf("**", 2);
  if (closeIdx === -1) return null;
  const trailing = trimmedLine.slice(closeIdx + 2).trim();
  if (trailing.length > 1 || (trailing.length === 1 && trailing !== ":")) return null;
  return trimmedLine.slice(2, closeIdx).replace(/:$/u, "").trim();
}

interface ParsedSeveritySections {
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
  readonly blockerItems: ReadonlyArray<string>;
  readonly majorItems: ReadonlyArray<string>;
}

function parseSeveritySections(markdown: string): ParsedSeveritySections {
  const lines = markdown.split(/\r?\n/u);
  let fence: FenceState | null = null;

  interface ActiveSection {
    readonly bucket: SeverityBucket;
    readonly headingLevel: number;
    readonly explicitCount: number | null;
    subheadingItems: string[];
    bulletItems: string[];
    tableItems: string[];
    sawTableHeader: boolean;
    sawTableSeparator: boolean;
    sawNone: boolean;
  }

  let active: ActiveSection | null = null;
  const totals: Record<SeverityBucket, number> = {
    blockers: 0,
    majors: 0,
    minors: 0,
  };
  const collectedItems: Record<"blockers" | "majors", string[]> = {
    blockers: [],
    majors: [],
  };

  const finalizeActive = () => {
    if (active === null) return;
    let count = 0;
    let items: ReadonlyArray<string> = [];

    if (active.subheadingItems.length > 0) {
      count = active.subheadingItems.length;
      items = active.subheadingItems;
    } else if (active.tableItems.length > 0) {
      count = active.tableItems.length;
      items = active.tableItems;
    } else if (active.bulletItems.length > 0) {
      count = active.bulletItems.length;
      items = active.bulletItems;
    } else if (!active.sawNone && active.explicitCount !== null) {
      count = active.explicitCount;
    }

    totals[active.bucket] += count;
    if (active.bucket === "blockers" || active.bucket === "majors") {
      collectedItems[active.bucket].push(...items);
    }
    active = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;

    const heading = parseAtxHeading(line);
    if (heading !== null) {
      const normalized = normalizeHeadingKey(heading.text);
      const bucket = classifySeverityHeading(normalized);
      if (bucket !== null) {
        finalizeActive();
        active = {
          bucket,
          headingLevel: heading.level,
          explicitCount: extractExplicitHeadingCount(heading.text),
          subheadingItems: [],
          bulletItems: [],
          tableItems: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
      if (active !== null && heading.level > active.headingLevel) {
        if (!isNonePlaceholder(heading.text)) {
          active.subheadingItems.push(heading.text);
        }
        continue;
      }
      finalizeActive();
      continue;
    }

    const boldHeader = parseStandaloneBoldSectionHeader(trimmed);
    if (boldHeader !== null) {
      const bucket = classifySeverityHeading(normalizeHeadingKey(boldHeader));
      if (bucket !== null) {
        finalizeActive();
        active = {
          bucket,
          headingLevel: 4,
          explicitCount: extractExplicitHeadingCount(boldHeader),
          subheadingItems: [],
          bulletItems: [],
          tableItems: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
    }

    if (active === null || trimmed.length === 0) continue;

    if (trimmed.startsWith("|")) {
      if (isTableSeparatorRow(trimmed)) {
        active.sawTableSeparator = true;
      } else if (!active.sawTableHeader && !active.sawTableSeparator) {
        active.sawTableHeader = true;
      } else {
        const rowText = parseTableRowText(trimmed);
        if (rowText !== null) {
          if (isNonePlaceholder(rowText)) {
            active.sawNone = true;
          } else {
            active.tableItems.push(rowText);
          }
        }
      }
      continue;
    }

    const listItem = parseTopLevelListItem(line);
    if (listItem !== null) {
      if (isNonePlaceholder(listItem)) {
        active.sawNone = true;
      } else {
        active.bulletItems.push(stripInlineMarkdown(listItem));
      }
      continue;
    }

    if (isNonePlaceholder(trimmed)) {
      active.sawNone = true;
    }
  }

  finalizeActive();

  return {
    blockersCount: totals.blockers,
    majorsCount: totals.majors,
    minorsCount: totals.minors,
    blockerItems: collectedItems.blockers,
    majorItems: collectedItems.majors,
  };
}

function matchVerdictToken(text: string): {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
} | null {
  const sample = stripInlineMarkdown(text).slice(0, 240);
  if (sample.length === 0) return null;

  if (/\b(?:changes\s+requested|request(?:ed)?\s+changes|needs?\s+changes)\b/iu.test(sample)) {
    return { label: "CHANGES REQUESTED", kind: "changes" };
  }
  if (/\b(?:do\s+not\s+(?:merge|approve|ship)|not\s+ready)\b/iu.test(sample)) {
    return { label: "BLOCK", kind: "block" };
  }
  if (/\b(?:block|blocked|reject|rejected)\b/iu.test(sample)) {
    return { label: "BLOCK", kind: "block" };
  }
  if (/\b(?:fail|failed)\b/iu.test(sample)) {
    return { label: "FAIL", kind: "block" };
  }
  if (
    /\b(?:approve(?:d)?\s+with\s+(?:nits|comments|minor)|conditional\s+approve)\b/iu.test(sample)
  ) {
    return { label: "APPROVE WITH NITS", kind: "warning" };
  }
  if (/\b(?:warn|warning|caution)\b/iu.test(sample)) {
    return { label: "WARNING", kind: "warning" };
  }
  if (/\b(?:approve|approved|lgtm)\b/iu.test(sample)) {
    return { label: "APPROVE", kind: "approve" };
  }
  if (/\b(?:ready(?:\s+to\s+merge)?|ship\s+it)\b/iu.test(sample)) {
    return { label: "READY", kind: "approve" };
  }
  if (/\b(?:pass|passed)\b/iu.test(sample)) {
    return { label: "PASS", kind: "approve" };
  }
  return null;
}

function extractExplicitVerdict(markdown: string): {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
} | null {
  const lines = markdown.split(/\r?\n/u);
  let fence: FenceState | null = null;
  let awaitingVerdictBody = false;
  let nonEmptySeen = 0;
  let earlyFallback: { readonly label: string; readonly kind: CouncilVerdictKind } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) continue;
    if (trimmed.length === 0) continue;

    nonEmptySeen += 1;
    const cleaned = stripInlineMarkdown(trimmed);

    if (awaitingVerdictBody) {
      awaitingVerdictBody = false;
      const bodyVerdict = matchVerdictToken(cleaned);
      if (bodyVerdict !== null) return bodyVerdict;
    }

    const heading = parseAtxHeading(line);
    if (heading !== null) {
      const normalized = normalizeHeadingKey(heading.text);
      if (
        normalized === "verdict" ||
        normalized === "decision" ||
        normalized === "overall verdict" ||
        normalized === "review verdict" ||
        normalized === "final verdict"
      ) {
        awaitingVerdictBody = true;
        continue;
      }
      if (/^(?:verdict|decision|status|recommendation)\s*[:—–-]/iu.test(heading.text)) {
        const inlineMatch = matchVerdictToken(heading.text);
        if (inlineMatch !== null) return inlineMatch;
      }
      continue;
    }

    const labelMatch =
      /^(?:overall\s+|final\s+|review\s+)?(?:verdict|decision|status|recommendation)\s*[:—–-]\s*(.+)$/iu.exec(
        cleaned,
      );
    if (labelMatch?.[1]) {
      const explicit = matchVerdictToken(labelMatch[1]);
      if (explicit !== null) return explicit;
    }

    if (earlyFallback === null && nonEmptySeen <= 8) {
      earlyFallback = matchVerdictToken(cleaned);
    }
  }

  return earlyFallback;
}

export function parseCouncilVerdict(markdown: string | null | undefined): CouncilVerdictSummary {
  if (!markdown || markdown.trim().length === 0) {
    return {
      label: "Pending",
      kind: "neutral",
      blockersCount: 0,
      majorsCount: 0,
      minorsCount: 0,
    };
  }

  const sections = parseSeveritySections(markdown);
  const explicit = extractExplicitVerdict(markdown);

  if (explicit !== null) {
    return {
      label: explicit.label,
      kind: explicit.kind,
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  if (sections.blockersCount > 0) {
    return {
      label: "BLOCK",
      kind: "block",
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  if (sections.majorsCount > 0) {
    return {
      label: "CHANGES REQUESTED",
      kind: "changes",
      blockersCount: sections.blockersCount,
      majorsCount: sections.majorsCount,
      minorsCount: sections.minorsCount,
    };
  }

  return {
    label: "Done",
    kind: "neutral",
    blockersCount: sections.blockersCount,
    majorsCount: sections.majorsCount,
    minorsCount: sections.minorsCount,
  };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
}

function resolveCompareSeatStatusLabel(
  entry: FleetAgentEntry,
  verdict: CouncilVerdictSummary,
): string {
  if (entry.isFailed) return "Failed";
  if (entry.isPaused) return "Paused";
  if (entry.isStopped) return entry.status === "cancelled" ? "Stopped" : "Interrupted";
  if (entry.isActive) return "Running";
  if (verdict.kind !== "neutral") return verdict.label;
  return "Done";
}

function resolveCompareSeatDuration(entry: FleetAgentEntry): string {
  const endMs =
    entry.completedAtMs ??
    (!entry.isActive && entry.updatedAtMs > entry.startedAtMs ? entry.updatedAtMs : null);
  return formatElapsedDuration(entry.startedAtMs, endMs);
}

export interface CouncilDigestSeat {
  readonly entry: FleetAgentEntry;
  readonly verdict: CouncilVerdictSummary;
  readonly markdown: string;
  readonly hasFullReport?: boolean | undefined;
}

function formatDigestModelLabel(entry: FleetAgentEntry): string {
  const providerMeta = resolveProviderVisualMeta(entry.providerDriver || entry.providerInstanceId);
  return [providerMeta.label, entry.model ?? null, entry.effort ? `(${entry.effort})` : null]
    .filter((part): part is string => part !== null && part.length > 0)
    .join(" · ");
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function resolveMissingReportReason(seat: CouncilDigestSeat): string {
  if (seat.entry.isActive) return "still running";
  if (seat.entry.isPaused) return "paused";
  return nonEmptyString(seat.markdown) !== null ? "preview only" : "no report";
}

function buildDigestCoverageLines(input: {
  readonly seatCount: number;
  readonly fullCount: number;
  readonly missing: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly truncated: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const summary = [
    pluralize(input.seatCount, "seat", "seats"),
    pluralize(input.fullCount, "full report", "full reports"),
  ];
  if (input.missing.length > 0) summary.push(`${input.missing.length} missing`);
  if (input.failed.length > 0) summary.push(`${input.failed.length} failed`);
  if (input.truncated.length > 0) summary.push(`${input.truncated.length} truncated`);
  const lines = [`**Coverage:** ${summary.join(" · ")}`];
  if (input.missing.length > 0) lines.push(`Missing: ${input.missing.join(", ")}`);
  if (input.failed.length > 0) lines.push(`Failed: ${input.failed.join(", ")}`);
  if (input.truncated.length > 0) lines.push(`Truncated: ${input.truncated.join(", ")}`);
  return lines;
}

const DIGEST_SECTION_TRUNCATION_MARKER = "\n…(truncated)";

// Water-filling: every section gets an equal share of the budget, and slack left by short
// sections is redistributed so later seats are never tail-chopped off the digest.
function allocateSectionBudgets(lengths: ReadonlyArray<number>, budget: number): number[] {
  const allocations = lengths.map(() => 0);
  let remaining = Math.max(0, budget);
  const order = lengths.map((_, index) => index).toSorted((a, b) => lengths[a]! - lengths[b]!);
  for (let position = 0; position < order.length; position += 1) {
    const index = order[position]!;
    const share = Math.floor(remaining / (order.length - position));
    allocations[index] = Math.min(lengths[index]!, share);
    remaining -= allocations[index];
  }
  return allocations;
}

function clipDigestSection(section: string, allocation: number): string | null {
  if (section.length <= allocation) return section;
  const room = allocation - DIGEST_SECTION_TRUNCATION_MARKER.length;
  if (room <= 0) return null;
  return `${section.slice(0, room).trimEnd()}${DIGEST_SECTION_TRUNCATION_MARKER}`;
}

function buildDigestSeatSection(seat: CouncilDigestSeat, reviewMode: boolean): string | null {
  const reportNote = seat.hasFullReport === false ? ", preview only" : "";
  if (!reviewMode) {
    const excerpt = truncatePreview(
      nonEmptyString(seat.markdown) ?? seat.entry.resultPreview,
      DIGEST_NON_REVIEW_EXCERPT_MAX_CHARS,
    );
    if (excerpt === null) return null;
    const heading = reportNote ? `${seat.entry.title} (preview only)` : seat.entry.title;
    return `\n\n### ${heading}\n${excerpt}`;
  }

  const sections = parseSeveritySections(seat.markdown);
  const blockers = sections.blockerItems.slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY);
  const majors = sections.majorItems.slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY);
  if (blockers.length === 0 && majors.length === 0) return null;

  const lines = ["", `### ${seat.entry.title} (${seat.verdict.label}${reportNote})`];
  for (const item of blockers) {
    lines.push(`- **[Blocker]** ${truncatePreview(item, DIGEST_ITEM_MAX_CHARS) ?? item}`);
  }
  for (const item of majors) {
    lines.push(`- **[Major]** ${truncatePreview(item, DIGEST_ITEM_MAX_CHARS) ?? item}`);
  }
  return `\n${lines.join("\n")}`;
}

export function buildCouncilCompareDigest(
  seats: ReadonlyArray<CouncilDigestSeat>,
  unresolvedSeatKeys: ReadonlyArray<string> = [],
): string {
  if (seats.length === 0 && unresolvedSeatKeys.length === 0) return "";

  const reviewMode = seats.some(
    (seat) => seat.verdict.blockersCount + seat.verdict.majorsCount + seat.verdict.minorsCount > 0,
  );

  const tableLines: string[] = reviewMode
    ? [
        "| Seat | Provider / Model | Verdict | Blockers | Majors | Minors |",
        "| --- | --- | --- | ---: | ---: | ---: |",
      ]
    : ["| Seat | Provider / Model | Status | Duration |", "| --- | --- | --- | --- |"];
  for (const seat of seats) {
    const title = escapeMarkdownTableCell(seat.entry.title);
    const modelLabel = escapeMarkdownTableCell(formatDigestModelLabel(seat.entry));
    tableLines.push(
      reviewMode
        ? `| ${title} | ${modelLabel} | ${escapeMarkdownTableCell(seat.verdict.label)} | ${seat.verdict.blockersCount} | ${seat.verdict.majorsCount} | ${seat.verdict.minorsCount} |`
        : `| ${title} | ${modelLabel} | ${escapeMarkdownTableCell(resolveCompareSeatStatusLabel(seat.entry, seat.verdict))} | ${escapeMarkdownTableCell(resolveCompareSeatDuration(seat.entry))} |`,
    );
  }
  const table = tableLines.join("\n");

  const isFullReport = (seat: CouncilDigestSeat) =>
    seat.hasFullReport ?? nonEmptyString(seat.markdown) !== null;
  const fullCount = seats.filter(isFullReport).length;
  const missing = [
    ...seats
      .filter((seat) => !isFullReport(seat))
      .map((seat) => `${seat.entry.title} (${resolveMissingReportReason(seat)})`),
    ...unresolvedSeatKeys.map((key) => `${key} (not found)`),
  ];
  const failed = seats.filter((seat) => seat.entry.isFailed).map((seat) => seat.entry.title);
  const coverageFor = (truncated: ReadonlyArray<string>) =>
    buildDigestCoverageLines({
      seatCount: seats.length + unresolvedSeatKeys.length,
      fullCount,
      missing,
      failed,
      truncated,
    }).join("\n");

  const rawSections = seats.flatMap((seat) => {
    const section = buildDigestSeatSection(seat, reviewMode);
    return section === null ? [] : [{ title: seat.entry.title, section }];
  });
  const digestHeading = "## Council Compare Digest";
  // Reserve the worst-case coverage header (every section truncated) so the real one always fits.
  const worstCaseCoverage = coverageFor(rawSections.map((item) => item.title));
  const fixedLength = digestHeading.length + 2 + worstCaseCoverage.length + 2 + table.length;
  const allocations = allocateSectionBudgets(
    rawSections.map((item) => item.section.length),
    DIGEST_MAX_CHARS - fixedLength,
  );

  const truncated: string[] = [];
  const sections: string[] = [];
  for (const [index, item] of rawSections.entries()) {
    const clipped = clipDigestSection(item.section, allocations[index]!);
    if (clipped !== item.section) truncated.push(item.title);
    if (clipped !== null) sections.push(clipped);
  }

  const joined = `${digestHeading}\n\n${coverageFor(truncated)}\n\n${table}${sections.join("")}`;
  if (joined.length <= DIGEST_MAX_CHARS) return joined;
  const boundary = joined.lastIndexOf("\n", DIGEST_MAX_CHARS);
  return joined.slice(0, boundary > 0 ? boundary : DIGEST_MAX_CHARS);
}

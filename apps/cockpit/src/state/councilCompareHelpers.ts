import type {
  WireDelegatedStructuredResult,
  WireDelegatedVerdict,
} from "@hobotnica/contracts/cockpitWireTypes";
import { getT, type Translator } from "../i18n/index.ts";
import { formatElapsedDuration } from "./elapsedTimer.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveProviderIdentityMeta } from "./providerOptions.ts";
import { nonEmptyString, truncatePreview } from "./valueHelpers.ts";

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
const DIGEST_EXCERPT_MAX_CHARS = 400;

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

export function isNonePlaceholder(text: string): boolean {
  const cleaned = stripInlineMarkdown(text)
    .replace(/[\u2018\u2019]/gu, "'")
    .toLowerCase()
    .replace(/[.!;:]+$/u, "")
    .trim();
  if (cleaned.length === 0) return true;
  if (
    cleaned === "none" ||
    cleaned === "n/a" ||
    cleaned === "na" ||
    cleaned === "nil" ||
    cleaned === "-" ||
    cleaned === "0" ||
    cleaned === "not applicable"
  ) {
    return true;
  }
  if (
    /^none(?:\s+(?:found|identified|detected|noted|raised|applicable|remaining|at\s+this\s+time))?$/u.test(
      cleaned,
    )
  ) {
    return true;
  }
  if (/^nothing(?:\s+(?:blocking|to\s+report|to\s+flag|to\s+note|found))?$/u.test(cleaned)) {
    return true;
  }
  return /^(?:no|zero)\s+(?:open\s+|known\s+|new\s+|blocking\s+|major\s+|minor\s+|critical\s+)?(?:blockers?|blocking(?:\s+issues?)?|critical(?:\s+issues?)?|majors?|minors?|nits?|nitpicks?|risks?|concerns?|issues?|findings?|recommendations?)(?:\s+(?:found|identified|detected|noted|raised|remaining|here|at\s+this\s+time|to\s+report))?$/u.test(
    cleaned,
  );
}

const CLEARANCE_ISSUE_NOUNS =
  "(?:blockers?|blocking(?:\\s+(?:issues?|findings?|items?|concerns?|problems?))?|critical(?:\\s+(?:issues?|findings?|items?|problems?))?|majors?(?:\\s+(?:issues?|findings?|items?|problems?))?|minors?(?:\\s+(?:issues?|findings?|items?|problems?))?|nits?|nitpicks?|risks?|concerns?|issues?|findings?|problems?|regressions?|warnings?|recommendations?)";
const CLEARANCE_TRAILING =
  "(?:\\s+(?:were|are|was|is)?\\s*(?:found|identified|detected|noted|raised|observed|remaining|remain|present|left|seen|spotted|to\\s+report|to\\s+flag|to\\s+note|to\\s+block(?:\\s+(?:merge|merging|release|shipping))?|here|so\\s+far|at\\s+this\\s+time|(?:in|for|on)\\s+this\\s+(?:revision|pr|diff|patch|changes?|commit|review|round|branch|milestone|release|file|files|code)))*";
const CLEARANCE_NO_ISSUES_CLAUSE = new RegExp(
  `^(?:(?:there\\s+(?:are|were|is|was)|(?:i|we)\\s+(?:found|saw|see|have|spotted|noticed)|overall[,:]?|currently[,:]?)\\s+)?(?:(?:no|zero|not\\s+a\\s+single|without)\\s+(?:[a-z-]+\\s+){0,3}?${CLEARANCE_ISSUE_NOUNS}(?:\\s+(?:or|and)\\s+(?:[a-z-]+\\s+){0,3}?${CLEARANCE_ISSUE_NOUNS})?|(?:(?:i|we)\\s+)?(?:did\\s+not|didn't|do\\s+not|don't|have\\s+not|haven't)\\s+(?:yet\\s+)?(?:find|see|spot|notice|identify|detect)\\s+(?:any\\s+)?(?:[a-z-]+\\s+){0,3}?${CLEARANCE_ISSUE_NOUNS})${CLEARANCE_TRAILING}$`,
  "u",
);
const CLEARANCE_NOTHING_CLAUSE =
  /^(?:there\s+is\s+)?nothing(?:\s+(?:is|here|else))?\s+(?:blocking|blocks|to\s+block|found|to\s+report|to\s+flag|to\s+note|critical|major|minor|risky|wrong)(?:\s+(?:merge|merging|release|shipping|landing|approval|this\s+(?:pr|revision|patch|changes?)|here|(?:in|for|on)\s+this\s+(?:revision|pr|diff|patch|changes?|review|round|milestone|release)|at\s+this\s+time))*$/u;
const CLEARANCE_DOES_NOT_BLOCK_CLAUSE = new RegExp(
  `^(?:this|it|these|none\\s+of\\s+(?:this|these)|the\\s+(?:changes?|patch|diff|pr|revision|issue|finding|item|note|comment|nit|suggestion))\\s+(?:(?:does|did|do|will|would|should|could|has|have)\\s+not|doesn't|didn't|don't|won't|wouldn't|shouldn't|couldn't|hasn't|haven't|never)\\s+(?:(?:yet|still|really|actually|currently|even|been)\\s+){0,2}(?:block|blocks|blocking|prevent|hold\\s+up|require\\s+changes|need\\s+changes)(?:\\s+(?:merge|merging|release|shipping|landing|approval|this\\s+(?:pr|revision|patch|changes?)|in\\s+this\\s+(?:revision|pr|diff|patch)))?$`,
  "u",
);
const CLEARANCE_NOT_A_BLOCKER_CLAUSE =
  /^(?:(?:this|it)\s+(?:is|isn't)\s+|it's\s+)?(?:not\s+(?:a\s+|an\s+)?(?:blocker|blocking(?:\s+issue)?|major(?:\s+issue)?|critical(?:\s+issue)?)|non[- ]?block(?:ing|er))(?:\s+(?:(?:for|in)\s+this\s+(?:pr|revision|milestone|release|diff|patch|merge)|for\s+merge|to\s+merge|here))?$/u;
const CLEARANCE_POSITIVE_CLAUSE =
  /^(?:all\s+clear|lgtm|looks?\s+(?:good|solid|clean|fine|ok|correct)(?:\s+to\s+(?:merge|ship|land))?|everything\s+looks?\s+(?:good|solid|clean|fine)|(?:ready|safe|good)\s+to\s+(?:merge|ship|land|go)|all\s+checks?\s+(?:pass|passed|passing))$/u;

export function isClearanceClause(text: string): boolean {
  const sample = normalizeCouncilNegationSample(text, 400).toLowerCase();
  if (sample.length === 0) return true;
  if (isNonePlaceholder(sample)) return true;
  const neg = hasNegatedCouncilApprovalOrPass(sample);
  if (neg.disapproval || neg.negatedPass) return false;
  const clauses = sample
    .split(/[.!?;]+/u)
    .map((part) => part.replace(/^[,:\s-]+|[,:\s-]+$/gu, "").trim())
    .filter((part) => part.length > 0);
  if (clauses.length === 0) return true;
  let sawClearance = false;
  for (const clause of clauses) {
    if (
      isNonePlaceholder(clause) ||
      CLEARANCE_NO_ISSUES_CLAUSE.test(clause) ||
      CLEARANCE_NOTHING_CLAUSE.test(clause) ||
      CLEARANCE_DOES_NOT_BLOCK_CLAUSE.test(clause) ||
      CLEARANCE_NOT_A_BLOCKER_CLAUSE.test(clause)
    ) {
      sawClearance = true;
      continue;
    }
    if (CLEARANCE_POSITIVE_CLAUSE.test(clause)) {
      continue;
    }
    return false;
  }
  return sawClearance;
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
  readonly minorItems: ReadonlyArray<string>;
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
    proseParagraphs: string[];
    currentParagraph: string[];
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
  const collectedItems: Record<SeverityBucket, string[]> = {
    blockers: [],
    majors: [],
    minors: [],
  };

  const flushParagraph = (section: ActiveSection) => {
    if (section.currentParagraph.length === 0) return;
    const text = stripInlineMarkdown(section.currentParagraph.join(" "));
    section.currentParagraph = [];
    if (text.length === 0) return;
    if (isClearanceClause(text)) {
      section.sawNone = true;
    } else {
      section.proseParagraphs.push(text);
    }
  };

  const finalizeActive = () => {
    if (active === null) return;
    flushParagraph(active);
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
    } else if (active.proseParagraphs.length > 0) {
      count = active.proseParagraphs.length;
      items = active.proseParagraphs;
    } else if (!active.sawNone && active.explicitCount !== null) {
      count = active.explicitCount;
    }

    totals[active.bucket] += count;
    collectedItems[active.bucket].push(...items);
    active = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceResult = updateFenceState(trimmed, fence);
    fence = fenceResult.next;
    if (fenceResult.isFenceLine || fence !== null) {
      if (active !== null) flushParagraph(active);
      continue;
    }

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
          proseParagraphs: [],
          currentParagraph: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
      if (active !== null && heading.level > active.headingLevel) {
        flushParagraph(active);
        if (!isClearanceClause(heading.text)) {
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
          proseParagraphs: [],
          currentParagraph: [],
          sawTableHeader: false,
          sawTableSeparator: false,
          sawNone: false,
        };
        continue;
      }
    }

    if (active === null) continue;
    if (trimmed.length === 0 || /^[-*_]{3,}$/u.test(trimmed)) {
      flushParagraph(active);
      continue;
    }

    if (trimmed.startsWith("|")) {
      flushParagraph(active);
      if (isTableSeparatorRow(trimmed)) {
        active.sawTableSeparator = true;
      } else if (!active.sawTableHeader && !active.sawTableSeparator) {
        active.sawTableHeader = true;
      } else {
        const rowText = parseTableRowText(trimmed);
        if (rowText !== null) {
          if (isClearanceClause(rowText)) {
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
      flushParagraph(active);
      if (isClearanceClause(listItem)) {
        active.sawNone = true;
      } else {
        active.bulletItems.push(stripInlineMarkdown(listItem));
      }
      continue;
    }

    if (/^\s{3,}(?:[-*+]|\d+[.)])\s/u.test(line)) {
      continue;
    }

    active.currentParagraph.push(trimmed.replace(/^>\s?/u, ""));
  }

  finalizeActive();

  return {
    blockersCount: totals.blockers,
    majorsCount: totals.majors,
    minorsCount: totals.minors,
    blockerItems: collectedItems.blockers,
    majorItems: collectedItems.majors,
    minorItems: collectedItems.minors,
  };
}

const NEGATION_LEAD =
  "(?:(?:do|does|did|have|has|had|is|are|was|were|will|would|should|could|must|can)\\s+not|cannot|(?:don't|doesn't|didn't|haven't|hasn't|hadn't|isn't|aren't|wasn't|weren't|won't|wouldn't|shouldn't|couldn't|mustn't|can't)|unable\\s+to|never|not)";
const INTERVENING_ADVERBS =
  "(?:(?:yet|still|really|fully|actually|currently|quite|even|completely|properly|cleanly|truly|ever|always|consistently|reliably|successfully|safely|entirely|totally|strictly|definitely|clearly|simply|just|all|been|be|being|able\\s+to|ready\\s+to)\\s+){0,3}";

const NEGATED_CHANGES_PATTERN =
  /\b(?:(?:no|zero|without|not\s+requesting)\s+(?:[a-z]+\s+){0,2}?(?:changes?\s+(?:requested|needed|required)|request(?:ed|ing)?\s+changes|needs?\s+changes)|(?:does\s+not|doesn't|do\s+not|don't)\s+needs?\s+changes)\b/giu;
const NEGATED_BLOCK_PATTERN = new RegExp(
  `\\b(?:(?:(?:does|did|do|will|would|should|could|has|have|had|is|are)\\s+not|doesn't|didn't|don't|won't|wouldn't|shouldn't|couldn't|hasn't|haven't|hadn't|isn't|aren't|never|without)\\s+${INTERVENING_ADVERBS}(?:[a-z]+\\s+)?(?:block|blocks|blocking|blocked|reject|rejects|rejected)|not\\s+${INTERVENING_ADVERBS}(?:a\\s+|an\\s+)?(?:blocker|blockers|blocking|blocked|rejected)|non[- ]?block(?:ing|er|ers)?|nothing\\s+(?:is\\s+)?block(?:ing|s)?|(?:no|zero|without)\\s+(?:[a-z]+\\s+){0,2}?(?:block|blocks|blocker|blockers|blocking|rejections?))\\b`,
  "giu",
);
const NEGATED_FAIL_PATTERN = new RegExp(
  `\\b(?:(?:(?:does|did|do|will|would|should|could|has|have|had|is|are)\\s+not|doesn't|didn't|don't|won't|wouldn't|shouldn't|couldn't|hasn't|haven't|hadn't|isn't|aren't|never)\\s+${INTERVENING_ADVERBS}(?:[a-z]+\\s+)?(?:fail|fails|failed|failing)|(?:no|zero|without)\\s+(?:[a-z]+\\s+){0,2}?(?:fail|fails|failed|failing|failures?)|not\\s+${INTERVENING_ADVERBS}(?:fail|failed|failing))\\b`,
  "giu",
);
const NEGATED_WARN_PATTERN = /\b(?:no|zero|without)\s+(?:[a-z]+\s+){0,2}?warnings?\b/giu;
const NEGATED_ISSUE_NOUNS_PATTERN =
  /\b(?:no|zero|without)\s+(?:[a-z]+\s+){0,2}?(?:blockers?|blocking|majors?|minors?|nits?|nitpicks?|issues?|concerns?|risks?|problems?|findings?|regressions?)\b/giu;
const EXPLICIT_DISAPPROVAL_PATTERN = new RegExp(
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:merge|approve|approved|approving|ship|shipped|ready)\\b`,
  "iu",
);
const NEGATED_PASS_PATTERN = new RegExp(
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:pass|passes|passing|passed)\\b`,
  "iu",
);
const NEGATED_POSITIVE_PATTERN = new RegExp(
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:lgtm|looks?\\s+(?:good|correct|right|fine|ok)|all\\s+good|pass|passes|passing|passed|verified)\\b`,
  "giu",
);

export function normalizeCouncilNegationSample(raw: string, maxChars: number): string {
  return stripInlineMarkdown(raw)
    .replace(/[\u2018\u2019]/gu, "'")
    .slice(0, maxChars);
}

export function stripNegatedCouncilIssues(sample: string): string {
  return sample
    .replace(NEGATED_CHANGES_PATTERN, " ")
    .replace(NEGATED_BLOCK_PATTERN, " ")
    .replace(NEGATED_FAIL_PATTERN, " ")
    .replace(NEGATED_WARN_PATTERN, " ")
    .replace(NEGATED_ISSUE_NOUNS_PATTERN, " ");
}

export function stripNegatedCouncilPositives(sample: string): string {
  return sample.replace(NEGATED_POSITIVE_PATTERN, " ");
}

export function hasNegatedCouncilApprovalOrPass(sample: string): {
  readonly disapproval: boolean;
  readonly negatedPass: boolean;
} {
  return {
    disapproval: EXPLICIT_DISAPPROVAL_PATTERN.test(sample),
    negatedPass: NEGATED_PASS_PATTERN.test(sample),
  };
}

export function hasNegatedBlockClause(text: string): boolean {
  const sample = normalizeCouncilNegationSample(text, 400);
  NEGATED_BLOCK_PATTERN.lastIndex = 0;
  return NEGATED_BLOCK_PATTERN.test(sample);
}

function matchVerdictToken(text: string): {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
} | null {
  const sample = normalizeCouncilNegationSample(text, 240);
  if (sample.length === 0) return null;

  // Neutralize negated non-blocking / non-failing / no-changes phrases before token matching
  // so sentences like "No blockers, APPROVE" or "Does not fail" are never misclassified.
  const stripped = stripNegatedCouncilIssues(sample);

  if (/\b(?:changes\s+requested|request(?:ed)?\s+changes|needs?\s+changes)\b/iu.test(stripped)) {
    return { label: "CHANGES REQUESTED", kind: "changes" };
  }
  const negation = hasNegatedCouncilApprovalOrPass(stripped);
  if (negation.disapproval) {
    return { label: "BLOCK", kind: "block" };
  }
  if (negation.negatedPass) {
    return { label: "FAIL", kind: "block" };
  }
  if (/\b(?:block|blocked|reject|rejected)\b/iu.test(stripped)) {
    return { label: "BLOCK", kind: "block" };
  }
  if (/\b(?:fail|failed)\b/iu.test(stripped)) {
    return { label: "FAIL", kind: "block" };
  }
  if (
    /\b(?:approve(?:d)?\s+with\s+(?:nits|comments|minor)|conditional\s+approve)\b/iu.test(stripped)
  ) {
    return { label: "APPROVE WITH NITS", kind: "warning" };
  }
  if (/\b(?:warn|warning|caution)\b/iu.test(stripped)) {
    return { label: "WARNING", kind: "warning" };
  }
  if (/\b(?:approve|approved|lgtm)\b/iu.test(stripped)) {
    return { label: "APPROVE", kind: "approve" };
  }
  if (/\b(?:ready(?:\s+to\s+merge)?|ship\s+it)\b/iu.test(stripped)) {
    return { label: "READY", kind: "approve" };
  }
  if (/\b(?:pass|passed)\b/iu.test(stripped)) {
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

export function formatCouncilVerdictLabel(label: string, t: Translator = getT("council")): string {
  switch (label) {
    case "APPROVE":
      return t("APPROVE");
    case "APPROVE WITH NITS":
      return t("APPROVE WITH NITS");
    case "BLOCK":
      return t("BLOCK");
    case "CHANGES REQUESTED":
      return t("CHANGES REQUESTED");
    case "Done":
      return t("Done");
    case "FAIL":
      return t("FAIL");
    case "NEUTRAL":
      return t("NEUTRAL");
    case "PASS":
      return t("PASS");
    case "Pending":
      return t("Pending");
    case "READY":
      return t("READY");
    case "WARNING":
      return t("WARNING");
    default:
      return label;
  }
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
  if (entry.isStopped) {
    if (entry.cancellationReason === "execution_timeout") {
      return "Timed out";
    }
    return entry.status === "cancelled" ? "Stopped" : "Interrupted";
  }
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

const PRIORITIES = ["blocker", "major", "minor"] as const;
type Priority = (typeof PRIORITIES)[number];

interface CouncilFinding {
  readonly priority: Priority;
  readonly issue: string;
  readonly source: string | null;
  readonly fix: string | null;
}

interface CouncilReview {
  readonly verdict: CouncilVerdictSummary;
  readonly summary: string | null;
  readonly findings: ReadonlyArray<CouncilFinding> | null;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFinding(value: unknown): CouncilFinding[] {
  if (!isObject(value)) return [];
  const { priority, issue, file, line, fix } = value;
  if (priority !== "blocker" && priority !== "major" && priority !== "minor") return [];
  if (typeof issue !== "string" || !issue.trim()) return [];
  const path = typeof file === "string" ? nonEmptyString(file) : null;
  const lineNumber =
    typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null;
  const source = lineNumber === null ? path : path ? `${path}:${lineNumber}` : `line ${lineNumber}`;
  return [
    {
      priority,
      issue: issue.trim(),
      source,
      fix: typeof fix === "string" ? nonEmptyString(fix) : null,
    },
  ];
}

// Accepted values can follow a caller-supplied schema. Only use review-shaped fields.
export function readCouncilReview(
  typed: WireDelegatedVerdict | undefined,
  result?: WireDelegatedStructuredResult,
): CouncilReview | undefined {
  const value = result?.status === "accepted" && isObject(result.value) ? result.value : null;
  const kind = typed?.verdict ?? value?.verdict;
  if (
    kind !== "block" &&
    kind !== "changes" &&
    kind !== "approve" &&
    kind !== "neutral" &&
    kind !== "warning"
  )
    return undefined;
  const items: ReadonlyArray<unknown> | null = Array.isArray(value?.findings)
    ? value.findings
    : null;
  const findings = items
    ?.flatMap(readFinding)
    .sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority));
  const count = (priority: Priority, reported: unknown) =>
    typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0
      ? reported
      : (findings?.filter((item) => item.priority === priority).length ?? 0);
  const blockersCount = count("blocker", typed?.blockersCount ?? value?.blockersCount);
  const majorsCount = count("major", typed?.majorsCount ?? value?.majorsCount);
  const minorsCount = count("minor", typed?.minorsCount ?? value?.minorsCount);
  const summary = typed?.summary ?? value?.summary;
  const emptyReview = items?.length === 0 && blockersCount + majorsCount + minorsCount === 0;
  return {
    verdict: {
      label: kind === "changes" ? "CHANGES REQUESTED" : kind.toUpperCase(),
      kind,
      blockersCount,
      majorsCount,
      minorsCount,
    },
    summary: typeof summary === "string" ? nonEmptyString(summary) : null,
    findings: findings && (findings.length > 0 || emptyReview) ? findings : null,
  };
}

export interface CouncilDigestSeat {
  readonly entry: FleetAgentEntry;
  readonly verdict: CouncilVerdictSummary;
  readonly markdown: string;
  readonly hasFullReport?: boolean | undefined;
  readonly review?: CouncilReview | undefined;
}

export function hasSplitVerdicts(seats: ReadonlyArray<CouncilDigestSeat>): boolean {
  return (
    seats.some(({ verdict }) => verdict.kind === "approve") &&
    seats.some(({ verdict }) => verdict.kind === "block" || verdict.kind === "changes")
  );
}

function formatDigestModelLabel(entry: FleetAgentEntry): string {
  const providerMeta = resolveProviderIdentityMeta(entry.providerDriver, entry.providerInstanceId);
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
  if (seat.review) return seat.review.summary ? "summary only" : "findings unavailable";
  return nonEmptyString(seat.markdown) !== null ? "preview only" : "no report";
}

function buildDigestCoverageLines(input: {
  readonly seatCount: number;
  readonly fullCount: number;
  readonly summaries: ReadonlyArray<string>;
  readonly missing: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly truncated: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const summary = [
    pluralize(input.seatCount, "seat", "seats"),
    pluralize(input.fullCount, "full report", "full reports"),
  ];
  if (input.summaries.length > 0) summary.push(`${input.summaries.length} summary only`);
  if (input.missing.length > 0) summary.push(`${input.missing.length} missing`);
  if (input.failed.length > 0) summary.push(`${input.failed.length} failed`);
  if (input.truncated.length > 0) summary.push(`${input.truncated.length} truncated`);
  const lines = [`**Coverage:** ${summary.join(" · ")}`];
  if (input.summaries.length > 0) lines.push(`Summary only: ${input.summaries.join(", ")}`);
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

interface DigestPart {
  readonly rank: number;
  readonly text: string;
}

function buildDigestParts(seat: CouncilDigestSeat, reviewMode: boolean): DigestPart[] {
  const findings = seat.review?.findings;
  // Reserve room for evidence when a single seat has only a short excerpt.
  const { title: name, seatIndex } = seat.entry;
  const title =
    reviewMode && name.length > 64
      ? [seatIndex === undefined ? null : `Seat ${seatIndex}`, truncatePreview(name, 52)]
          .filter(Boolean)
          .join(" · ")
      : name;
  if (findings?.length) {
    const author = `${title} (${seat.verdict.label})`;
    return findings.map(({ priority, issue, source, fix }) => {
      const label = priority[0]!.toUpperCase() + priority.slice(1);
      const evidence = source ? ` (${source})` : "";
      const proposal = fix ? ` · Fix: ${fix}` : "";
      const line = `- **[${label}]** ${author} · ${issue}${evidence}${proposal}`;
      return { rank: PRIORITIES.indexOf(priority), text: `\n${line.replace(/\s+/gu, " ")}` };
    });
  }

  const note = seat.hasFullReport === false ? resolveMissingReportReason(seat) : "";
  const labels = [reviewMode ? seat.verdict.label : "", note].filter(Boolean);
  const heading = labels.length ? `${title} (${labels.join(", ")})` : title;
  const lines: string[] = [];
  if (reviewMode && !findings) {
    const { blockerItems, majorItems, minorItems } = parseSeveritySections(seat.markdown);
    for (const [label, items] of [
      ["Blocker", blockerItems],
      ["Major", majorItems],
      ["Minor", minorItems],
    ] as const) {
      for (const item of items.slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY)) {
        lines.push(`- **[${label}]** ${truncatePreview(item, DIGEST_ITEM_MAX_CHARS) ?? item}`);
      }
    }
  }
  if (lines.length === 0) {
    const prose = nonEmptyString(seat.markdown) ?? seat.entry.resultPreview;
    const summary = seat.review?.summary;
    const excerpt = truncatePreview(prose, DIGEST_EXCERPT_MAX_CHARS);
    if (summary && summary !== prose)
      lines.push(truncatePreview(summary, DIGEST_EXCERPT_MAX_CHARS)!);
    if (excerpt) lines.push(excerpt);
  }
  if (!lines.length) return [];
  return [{ rank: PRIORITIES.length, text: `\n\n### ${heading}\n${lines.join("\n")}` }];
}

export function buildCouncilCompareDigest(
  seats: ReadonlyArray<CouncilDigestSeat>,
  unresolvedSeatKeys: ReadonlyArray<string> = [],
): string {
  if (seats.length === 0 && unresolvedSeatKeys.length === 0) return "";

  const reviewMode = seats.some(
    (seat) =>
      seat.review !== undefined ||
      seat.verdict.kind === "block" ||
      seat.verdict.blockersCount + seat.verdict.majorsCount + seat.verdict.minorsCount > 0,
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
  if (seats.some((seat) => seat.review?.findings?.length)) tableLines.push("");
  const table = (hasSplitVerdicts(seats) ? "**Split verdicts**\n\n" : "") + tableLines.join("\n");

  const isFullReport = (seat: CouncilDigestSeat) =>
    seat.hasFullReport ?? nonEmptyString(seat.markdown) !== null;
  const fullCount = seats.filter(isFullReport).length;
  const incomplete = seats.filter((seat) => !isFullReport(seat));
  const summaries = incomplete
    .filter((seat) => seat.review?.summary)
    .map((seat) => seat.entry.title);
  const missing = [
    ...incomplete
      .filter((seat) => !seat.review?.summary)
      .map((seat) => `${seat.entry.title} (${resolveMissingReportReason(seat)})`),
    ...unresolvedSeatKeys.map((key) => `${key} (not found)`),
  ];
  const failed = seats.filter((seat) => seat.entry.isFailed).map((seat) => seat.entry.title);
  const coverageFor = (truncated: ReadonlyArray<string>) =>
    buildDigestCoverageLines({
      seatCount: seats.length + unresolvedSeatKeys.length,
      fullCount,
      summaries,
      missing,
      failed,
      truncated,
    }).join("\n");

  const rawSections = seats
    .map((seat) => {
      const parts = buildDigestParts(seat, reviewMode);
      const length = parts.reduce((sum, part) => sum + part.text.length, 0);
      return { seat, title: seat.entry.title, parts, length };
    })
    .filter(({ length }) => length > 0);
  const digestHeading = "## Council Compare Digest";
  // Reserve the worst-case coverage header (every section truncated) so the real one always fits.
  const worstCaseCoverage = coverageFor(rawSections.map((item) => item.title));
  const fixedLength = digestHeading.length + 2 + worstCaseCoverage.length + 2 + table.length;
  // A large round can exhaust the entire digest on metadata before the first finding.
  if (reviewMode && fixedLength + rawSections.length * 120 > DIGEST_MAX_CHARS) {
    const tallies = new Map<string, number>();
    for (const { verdict, entry } of seats) {
      const label =
        verdict.kind === "neutral"
          ? resolveCompareSeatStatusLabel(entry, verdict).toLowerCase()
          : verdict.kind;
      tallies.set(label, (tallies.get(label) ?? 0) + 1);
    }
    const totals = Array.from(tallies, ([kind, count]) => `${count} ${kind}`).join(" · ");
    const priority = ({ seat }: (typeof rawSections)[number]) =>
      seat.verdict.kind === "block" || seat.verdict.blockersCount > 0
        ? 0
        : seat.entry.isFailed || seat.verdict.kind === "changes"
          ? 1
          : 2;
    const blockingSeats = seats.flatMap(({ entry, verdict }) =>
      (verdict.kind === "block" || verdict.blockersCount > 0) && entry.seatIndex !== undefined
        ? [entry.seatIndex]
        : [],
    );
    const header = [
      digestHeading,
      coverageFor([]).split("\n")[0],
      hasSplitVerdicts(seats) ? "**Split verdicts**" : "",
      totals,
      blockingSeats.length > 0 ? `Blocking seat indexes: ${blockingSeats.join(", ")}` : "",
      "Seat table omitted. Excerpts follow in priority order.",
    ]
      .filter(Boolean)
      .join("\n");
    const remaining = DIGEST_MAX_CHARS - header.length - 64;
    let body = "";
    let omitted = rawSections.length;
    for (const { parts } of rawSections.toSorted((a, b) => priority(a) - priority(b))) {
      const text = parts.map((part) => part.text).join("");
      const excerpt = truncatePreview(text, 500);
      if (!excerpt || body.length + excerpt.length + 2 > remaining) break;
      body += "\n\n" + excerpt;
      omitted--;
    }
    return header + body + (omitted > 0 ? `\n\n${omitted} additional reports omitted.` : "");
  }
  const allocations = allocateSectionBudgets(
    rawSections.map((item) => item.length),
    DIGEST_MAX_CHARS - fixedLength,
  );

  // Budget each seat before ordering the findings across the round.
  const truncated: string[] = [];
  const sections: DigestPart[] = [];
  for (const [index, item] of rawSections.entries()) {
    const allocation = allocations[index]!;
    if (item.length <= allocation) {
      sections.push(...item.parts);
      continue;
    }
    truncated.push(item.title);
    let room = allocation - DIGEST_SECTION_TRUNCATION_MARKER.length;
    for (const part of item.parts) {
      if (room <= 0) break;
      if (part.text.length >= room) {
        const text = part.text.slice(0, room).trimEnd() + DIGEST_SECTION_TRUNCATION_MARKER;
        sections.push({ rank: part.rank, text });
        break;
      }
      sections.push(part);
      room -= part.text.length;
    }
  }

  const body = sections
    .sort((a, b) => a.rank - b.rank)
    .map((part) => part.text)
    .join("");
  const joined = `${digestHeading}\n\n${coverageFor(truncated)}\n\n${table}${body}`;
  if (joined.length <= DIGEST_MAX_CHARS) return joined;
  const boundary = joined.lastIndexOf("\n", DIGEST_MAX_CHARS);
  return joined.slice(0, boundary > 0 ? boundary : DIGEST_MAX_CHARS);
}

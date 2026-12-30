import { registerSessionTeardown } from "./store/sessionTeardown.ts";
import { truncatePreview } from "./valueHelpers.ts";

/**
 * One Markdown pass over a seat report. Verdict, headings, findings and severity counts all come
 * from this parse, so the digest, the matrix and the raw columns can never disagree.
 */

export type CouncilCellSeverity = "blocker" | "major" | "risk" | "minor" | "note" | "pass" | "na";
export type CouncilVerdictKind = "block" | "approve" | "changes" | "warning" | "neutral";

export interface MarkdownHeadingAnchor {
  readonly id: string;
  readonly normalizedKey: string;
  readonly text: string;
  readonly level: number;
}

export interface ParsedFileAnchor {
  readonly label: string;
  readonly file: string;
  readonly path?: string;
  readonly line: number | null;
}

export interface CouncilReportItem {
  readonly topicLabel: string | null;
  readonly sectionLabel: string | null;
  readonly fileAnchor: ParsedFileAnchor | null;
  readonly severity: CouncilCellSeverity;
  /** The seat stated this severity (tag, field or severity heading) instead of us inferring it. */
  readonly explicit: boolean;
  /** A titled finding with a severity tag or metadata fields; never folded into a severity bucket. */
  readonly structured: boolean;
  readonly headline: string;
  readonly detail: string | null;
  readonly codeSnippet: string | null;
  readonly sourceHeadingKey: string | null;
  /** Unclipped plain text for digests. */
  readonly text: string;
}

const BUCKET_SEVERITIES = {
  "bucket:blockers": ["blocker"],
  "bucket:majors": ["major"],
  "bucket:minor-risks": ["risk", "minor", "note"],
  "bucket:summary": ["pass"],
} as const satisfies Readonly<Record<string, ReadonlyArray<CouncilCellSeverity>>>;

export type CouncilBucketKey = keyof typeof BUCKET_SEVERITIES;

export function councilBucketFor(severity: CouncilCellSeverity): CouncilBucketKey {
  for (const [key, severities] of Object.entries(BUCKET_SEVERITIES)) {
    if ((severities as ReadonlyArray<CouncilCellSeverity>).includes(severity)) {
      return key as CouncilBucketKey;
    }
  }
  return "bucket:minor-risks";
}

export interface CouncilBucketClearance {
  readonly label: string;
  readonly excerpt: string;
  readonly sourceHeadingKey: string | null;
}

export interface CouncilVerdictToken {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
}

export interface ParsedCouncilReport {
  readonly headings: ReadonlyArray<MarkdownHeadingAnchor>;
  readonly items: ReadonlyArray<CouncilReportItem>;
  readonly bucketClearances: ReadonlyMap<CouncilBucketKey, CouncilBucketClearance>;
  readonly summary: string | null;
  readonly verdict: CouncilVerdictToken | null;
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
}

const LABEL_MAX_CHARS = 96;
const EXCERPT_MAX_CHARS = 360;
const STRUCTURED_EXCERPT_MAX_CHARS = 640;
const ITEM_MAX_CHARS = 160;
const SNIPPET_MAX_LINES = 14;

function unwrapMarkdownLinks(input: string): string {
  if (!input.includes("[")) return input;
  const len = input.length;
  let out = "";
  let cursor = 0;
  let i = 0;
  while (i < len) {
    const open = input.indexOf("[", i);
    if (open === -1) break;
    const close = input.indexOf("]", open + 1);
    if (close === -1) break;
    // Pick the innermost `[` before `]` so `[outer [label](url)` unwraps `[label](url)` in O(N).
    const innerOpen = input.lastIndexOf("[", close - 1);
    const labelStart = innerOpen > open ? innerOpen : open;
    if (close > labelStart + 1 && input.charCodeAt(close + 1) === 40 /* ( */) {
      const parenClose = input.indexOf(")", close + 2);
      if (parenClose === -1) break;
      out += input.slice(cursor, labelStart);
      out += input.slice(labelStart + 1, close);
      cursor = parenClose + 1;
      i = parenClose + 1;
    } else {
      i = close + 1;
    }
  }
  return cursor === 0 ? input : out + input.slice(cursor);
}

export function stripInlineMarkdown(raw: string): string {
  let text = unwrapMarkdownLinks(raw.trim());
  // Underscores inside identifiers and paths are content, not emphasis.
  text = text.replace(/[*`~]/gu, "").replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/gu, "");
  return text.replace(/\s+/gu, " ").trim();
}

/** Word-safe clip that preserves line breaks and avoids slicing words in half. */
export function clipWordSafe(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const budget = Math.max(1, maxChars - 1);
  const candidate = trimmed.slice(0, budget);
  const lastSpace = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf("\n"));
  const cut = lastSpace >= Math.floor(budget * 0.65) ? candidate.slice(0, lastSpace) : candidate;
  return `${cut.replace(/[\s,;:-]+$/u, "")}…`;
}

/** Strips leading outline prefixes like "1. ", "2.1) ", or "3 - " for clean display titles. */
export function stripOrdinalPrefix(raw: string): string {
  const cleaned = stripInlineMarkdown(raw);
  const stripped = cleaned.replace(/^\d+(?:\.\d+)*[.):-]\s+/u, "").trim();
  return stripped.length > 0 ? stripped : cleaned;
}

export function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(?:\s|$)/u.exec(text);
  return match?.[1] ?? text;
}

const FILE_ANCHOR_PATTERN =
  /(?:^|[^A-Za-z0-9_@./-])([A-Za-z0-9_@./-]+\.(?:tsx?|jsx?|css|scss|rs|py|go|sql|json|toml|ya?ml|md|html|sh|vue|svelte|c|cpp|h|hpp|java|rb))(?:[:#]L?(\d+))?(?![A-Za-z0-9_])/u;

export function toFileAnchor(path: string, line: number | null): ParsedFileAnchor {
  const normalizedPath = path
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^(?:\.\/)+/u, "");
  const basename = normalizedPath.split("/").pop() ?? normalizedPath;
  return {
    label: line === null ? basename : `${basename}:${line}`,
    file: basename.toLowerCase(),
    path: normalizedPath.toLowerCase(),
    line,
  };
}

export function fileAnchorsCompatible(a: ParsedFileAnchor, b: ParsedFileAnchor): boolean {
  if (a.file !== b.file) return false;
  const pathA = a.path ?? a.file;
  const pathB = b.path ?? b.file;
  if (!pathA.includes("/") || !pathB.includes("/")) return true;
  return pathA === pathB || pathA.endsWith(`/${pathB}`) || pathB.endsWith(`/${pathA}`);
}

function extractFileAnchor(text: string): ParsedFileAnchor | null {
  const match = FILE_ANCHOR_PATTERN.exec(text);
  if (!match?.[1]) return null;
  const line = match[2] ? Number(match[2]) : null;
  return toFileAnchor(
    match[1],
    line !== null && Number.isSafeInteger(line) && line > 0 ? line : null,
  );
}

export function normalizeHeadingKey(rawText: string): string {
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

interface ScannedLine {
  readonly raw: string;
  readonly trimmed: string;
  readonly kind: "text" | "fence" | "code";
  readonly heading: MarkdownHeadingAnchor | null;
}

const MAX_ANCHOR_LEVEL = 4;

function parseAtxHeading(line: string): { readonly level: number; readonly text: string } | null {
  let idx = 0;
  while (idx < 3 && line[idx] === " ") idx += 1;
  let hashes = 0;
  while (line[idx + hashes] === "#") hashes += 1;
  if (hashes < 1 || hashes > 6) return null;
  const afterHashes = line[idx + hashes];
  if (afterHashes !== " " && afterHashes !== "\t") return null;

  let body = line.slice(idx + hashes).trim();
  // Strip optional closing hashes preceded by whitespace.
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") end -= 1;
  if (end < body.length && (end === 0 || body[end - 1] === " " || body[end - 1] === "\t")) {
    body = body.slice(0, end).trim();
  }
  const text = stripInlineMarkdown(body);
  return text.length > 0 ? { level: hashes, text } : null;
}

function scanMarkdown(markdown: string): ReadonlyArray<ScannedLine> {
  const usedIds = new Map<string, number>();
  let fence: string | null = null;
  return markdown.split(/\r?\n/u).map((raw) => {
    const trimmed = raw.trim();
    const marker = /^(?:`{3,}(?!.*`)|~{3,})/u.exec(trimmed)?.[0];
    if (fence !== null) {
      const closes =
        marker !== undefined &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        trimmed.length === marker.length;
      if (closes) fence = null;
      return { raw, trimmed, kind: closes ? "fence" : "code", heading: null };
    }
    if (marker !== undefined) {
      fence = marker;
      return { raw, trimmed, kind: "fence", heading: null };
    }
    const atx = parseAtxHeading(raw);
    if (atx === null) return { raw, trimmed, kind: "text", heading: null };
    const normalizedKey = normalizeHeadingKey(atx.text);
    let id = "";
    if (atx.level <= MAX_ANCHOR_LEVEL) {
      const baseId = slugifyHeading(normalizedKey);
      const count = (usedIds.get(baseId) ?? 0) + 1;
      usedIds.set(baseId, count);
      id = count === 1 ? baseId : `${baseId}-${count}`;
    }
    return { raw, trimmed, kind: "text", heading: { id, normalizedKey, ...atx } };
  });
}

function headingAnchors(lines: ReadonlyArray<ScannedLine>): ReadonlyArray<MarkdownHeadingAnchor> {
  return lines.flatMap(({ heading }) =>
    heading !== null && heading.level <= MAX_ANCHOR_LEVEL ? [heading] : [],
  );
}

export function extractMarkdownHeadings(
  markdown: string | null | undefined,
): ReadonlyArray<MarkdownHeadingAnchor> {
  return markdown ? headingAnchors(scanMarkdown(markdown)) : [];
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

function isNonePlaceholder(text: string): boolean {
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

function isClearanceClause(text: string): boolean {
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
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:merge|approve|approved|approving|ship|shipped|ready|lgtm)\\b`,
  "iu",
);
const NEGATED_PASS_PATTERN = new RegExp(
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:a\\s+)?(?:pass|passes|passing|passed)\\b`,
  "iu",
);
const NEGATED_POSITIVE_PATTERN = new RegExp(
  `\\b${NEGATION_LEAD}\\s+${INTERVENING_ADVERBS}(?:a\\s+)?(?:lgtm|looks?\\s+(?:good|correct|right|fine|ok)|all\\s+good|pass|passes|passing|passed|verified)\\b`,
  "giu",
);

function normalizeCouncilNegationSample(raw: string, maxChars: number): string {
  return stripInlineMarkdown(raw)
    .replace(/[\u2018\u2019]/gu, "'")
    .slice(0, maxChars);
}

function stripNegatedCouncilIssues(sample: string): string {
  return sample
    .replace(NEGATED_CHANGES_PATTERN, " ")
    .replace(NEGATED_BLOCK_PATTERN, " ")
    .replace(NEGATED_FAIL_PATTERN, " ")
    .replace(NEGATED_WARN_PATTERN, " ")
    .replace(NEGATED_ISSUE_NOUNS_PATTERN, " ");
}

function stripNegatedCouncilPositives(sample: string): string {
  return sample.replace(NEGATED_POSITIVE_PATTERN, " ");
}

function hasNegatedCouncilApprovalOrPass(sample: string): {
  readonly disapproval: boolean;
  readonly negatedPass: boolean;
} {
  return {
    disapproval: EXPLICIT_DISAPPROVAL_PATTERN.test(sample),
    negatedPass: NEGATED_PASS_PATTERN.test(sample),
  };
}

const NOT_A_BLOCKER_PATTERN =
  /(?:\bnot|n't)\s+(?:(?:really|actually|currently|strictly|necessarily)\s+)?an?\s+(?:(?:merge|release|hard|real)\s+)?blocker\b/iu;
// "CI does not block merge when tests fail" is a defect, so the phrase must end its clause.
const DOES_NOT_BLOCK_MERGE_PATTERN =
  /(?:\bnot|\bnever|n't)\s+(?:(?:really|actually|currently|strictly|necessarily)\s+)?block(?:ing)?\s+(?:(?:the|this|a)\s+)?(?:merge|merging|release|releasing|shipping|landing|approval|pr)(?:\s+(?:here|for\s+now|yet))?\s*(?:$|[.;!?)\]]|,\s*(?:but|and|though)\b)/iu;
const NON_BLOCKING_LABEL_PATTERN = /(?:^|[([]\s*)non[- ]?block(?:ing|er)\s*(?:$|[)\]:.])/iu;

/**
 * Whether the item itself says it does not hold up the merge. "Worker does not block shutdown" and
 * "uses a non-blocking write" describe the defect, so any other negated "block" keeps the bucket.
 */
function deniesBlocking(text: string): boolean {
  const sample = normalizeCouncilNegationSample(text, 400);
  return (
    NOT_A_BLOCKER_PATTERN.test(sample) ||
    DOES_NOT_BLOCK_MERGE_PATTERN.test(sample) ||
    NON_BLOCKING_LABEL_PATTERN.test(sample)
  );
}

const CHANGE_NOUN =
  "(?:pr|mr|pull\\s+request|changes?|changeset|patch|diff|implementation|revision|commit|branch|fix|design|approach|plan)";
const CHANGE_SUBJECT = `(?:(?:this|(?:(?:this|the)\\s+)?${CHANGE_NOUN})\\s+(?:(?:is|are|looks|seems)\\s+)?(?:now\\s+)?)`;
const APPROVAL_FORMS = [
  `(?:(?:i|we)(?:'d)?\\s+(?:(?:would|can|fully|hereby|recommend(?:\\s+(?:we|to))?)\\s+)*)?approve(?:\\s+(?:of\\s+)?(?:it|this|(?:(?:this|the)\\s+)?(?:(?:current|latest)\\s+)?${CHANGE_NOUN}))?`,
  `${CHANGE_SUBJECT}?(?:approved|lgtm)`,
  "conditional\\s+approve",
  `(?:${CHANGE_SUBJECT}|(?:it|everything|all)(?:\\s+is|'s)\\s+)?ready\\s+(?:to|for)\\s+merge`,
  `${CHANGE_SUBJECT}?ready`,
  "(?:let's\\s+)?ship\\s+it",
].join("|");
const VERDICT_LEAD =
  "(?:(?:(?:my|our|the)\\s+)?(?:(?:overall|final)\\s+)?(?:overall|verdict|decision|recommendation|conclusion|assessment|vote)(?:\\s+is)?\\s*[:,]?\\s+(?:to\\s+)?)?";
// The verdict must close its clause: "Approved reviews are counted" and "Approve once CI passes" go on.
const VERDICT_TAIL =
  "(?:\\s+(?:as[- ]is|for\\s+merge|to\\s+merge))?(?:\\s+(?:with|without|but|though)\\b|\\s+and\\s+(?:lgtm|ready|ship|approved?)\\b|\\s*(?:$|[^\\p{L}\\p{N}\\s/_'-]))";
const STATED_APPROVAL_PATTERN = new RegExp(
  `^(?:(?:and|so)\\s+)?${VERDICT_LEAD}(?:${APPROVAL_FORMS})${VERDICT_TAIL}`,
  "iu",
);
const TRAILING_APPROVAL_PATTERN = /,\s+(?:so\s+)?(?:approve|lgtm|ship\s+it|ready\s+to\s+merge)$/iu;

/** The sentences that state an approval, as opposed to prose that mentions one. */
function statedApprovals(sample: string): string {
  return sample
    .split(/[.!?;]+(?:\s+|$)|\s+[—–-]\s+/u)
    .map((sentence) => sentence.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(
      (sentence) =>
        STATED_APPROVAL_PATTERN.test(sentence) || TRAILING_APPROVAL_PATTERN.test(sentence),
    )
    .join(". ");
}

function matchVerdictToken(
  text: string,
  strictProse = false,
): {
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

  const positiveSafe = stripNegatedCouncilPositives(stripped);
  const approvals = strictProse ? statedApprovals(positiveSafe) : positiveSafe;
  const matchesTerm = (pattern: RegExp, terminalPattern: RegExp) =>
    strictProse
      ? sample.length <= 64 && terminalPattern.test(positiveSafe)
      : pattern.test(positiveSafe);

  if (
    matchesTerm(
      /\b(?:block|blocked|reject|rejected)\b/iu,
      /\b(?:block|blocked|reject|rejected)[.!?)}\]]*\s*$/iu,
    )
  ) {
    return { label: "BLOCK", kind: "block" };
  }
  if (matchesTerm(/\b(?:fail|failed)\b/iu, /\b(?:fail|failed)[.!?)}\]]*\s*$/iu)) {
    return { label: "FAIL", kind: "block" };
  }
  if (
    /\b(?:approve(?:d)?\s+with\s+(?:nits|comments|minor)|conditional\s+approve)\b/iu.test(approvals)
  ) {
    return { label: "APPROVE WITH NITS", kind: "warning" };
  }
  if (
    matchesTerm(
      /\b(?:warn|warning|caution)\b/iu,
      /^(?:warn|warning|caution)\b|\b(?:warn|warning|caution)[.!?)}\]]*\s*$/iu,
    )
  ) {
    return { label: "WARNING", kind: "warning" };
  }
  if (/\b(?:approve|approved|lgtm)\b/iu.test(approvals)) {
    return { label: "APPROVE", kind: "approve" };
  }
  if (/\b(?:ready|ship\s+it)\b/iu.test(approvals)) {
    return { label: "READY", kind: "approve" };
  }
  if (matchesTerm(/\b(?:pass|passed)\b/iu, /\b(?:pass|passed)[.!?)}\]]*\s*$/iu)) {
    return { label: "PASS", kind: "approve" };
  }
  return null;
}

const SEVERITY_BY_WORD: ReadonlyMap<string, CouncilCellSeverity> = new Map([
  ["blocker", "blocker"],
  ["blocking", "blocker"],
  ["critical", "blocker"],
  ["p0", "blocker"],
  ["major", "major"],
  ["high", "major"],
  ["p1", "major"],
  ["risk", "risk"],
  ["warning", "risk"],
  ["medium", "risk"],
  ["minor", "minor"],
  ["nit", "minor"],
  ["low", "minor"],
  ["p2", "minor"],
  ["note", "note"],
  ["info", "note"],
  ["suggestion", "note"],
  ["p3", "note"],
  ["pass", "pass"],
  ["ok", "pass"],
  ["approve", "pass"],
]);

export function readSeverityValue(value: unknown): CouncilCellSeverity | null {
  return typeof value === "string"
    ? (SEVERITY_BY_WORD.get(value.trim().toLowerCase()) ?? null)
    : null;
}

const CATEGORY_TAGS = new Set(
  "bug perf performance security ux ui dx a11y test tests docs simplify refactor cleanup correctness reliability severity priority".split(
    " ",
  ),
);

/** Reads `P1`, `P1 | BUG` or `Severity: high` from inside a tag; null when it is ordinary text. */
function readTagGroup(
  inner: string,
): { readonly severity: CouncilCellSeverity | null; readonly known: boolean } | null {
  const words = inner
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  if (words.length === 0) return null;
  if (words.every((word) => SEVERITY_BY_WORD.has(word) || CATEGORY_TAGS.has(word))) {
    const word = words.find((candidate) => SEVERITY_BY_WORD.has(candidate));
    return { severity: readSeverityValue(word), known: true };
  }
  return /^[A-Z][A-Z0-9 _/&+-]+$/u.test(inner) ? { severity: null, known: false } : null;
}

interface PeeledTitle {
  readonly rest: string;
  readonly severity: CouncilCellSeverity | null;
  /** Severity came from a bracketed tag or P-code rather than a leading word such as `Major:`. */
  readonly tagged: boolean;
}

/**
 * Strips outline numbers, emoji and `[P1] [BUG]` style prefixes so unrelated findings never align
 * on shared tags. The first stated severity wins.
 */
function peelTags(raw: string): PeeledTitle {
  const untagged = raw.trim().replace(/^\d+(?:\.\d+)*[.):-]\s+/u, "");
  let rest = raw.trim();
  let severity: CouncilCellSeverity | null = null;
  let tagged = false;
  let strippedUnknown = false;
  for (;;) {
    const outline =
      /^(?:(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+\s*|(?:(?:finding|issue)\s+#?)?\d+(?:\.\d+)*\s*[.):–—-]\s+)/iu.exec(
        rest,
      );
    if (outline) {
      rest = rest.slice(outline[0].length);
      continue;
    }
    const bracket = /^(?:`?[[(]([^\][()]{1,40})[\])]`?|`([^`]{1,24})`)\s*[:–—·|-]*\s*/u.exec(rest);
    if (bracket) {
      const inner = (bracket[1] ?? bracket[2]!).trim();
      const group = readTagGroup(inner);
      const isSquare = /^`?\[/u.test(rest);
      if (group && (group.severity !== null || (isSquare && !rest.startsWith("]")))) {
        severity ??= group.severity;
        tagged ||= group.severity !== null;
        strippedUnknown ||= !group.known;
        rest = rest.slice(bracket[0].length);
        continue;
      }
    }
    const lead =
      /^(p[0-3])(?:\s*[:–—·|./)-]+\s*|\s+|$)/iu.exec(rest) ??
      /^(blocker|blocking|critical|major|high|medium|low|risk|warning|minor|nit|note|info|pass)(?:\s+#?\d+)?(?:\s*:\s*|\s+[–—-]\s+|\s*—\s*)/iu.exec(
        rest,
      );
    if (!lead) break;
    severity ??= readSeverityValue(lead[1]);
    tagged ||= /^p\d/iu.test(lead[1]!);
    rest = rest.slice(lead[0].length);
  }
  const trailing = /\s*[[(]([^\][()]{1,40})[\])]\s*$/u.exec(rest);
  const trailingGroup = trailing ? readTagGroup(trailing[1]!) : null;
  if (trailing && trailing.index > 0 && trailingGroup?.known && trailingGroup.severity !== null) {
    severity ??= trailingGroup.severity;
    tagged = true;
    rest = rest.slice(0, trailing.index);
  }
  // `[SSR] Hydration mismatch` keeps its tag: without a severity it is part of the title.
  if (severity === null && strippedUnknown) rest = untagged;
  return { rest: rest.trim(), severity, tagged };
}

const NON_BLOCKING_PATTERN = /\bnon[- ]?block(?:ing|er|ers)?\b/gu;

export function inferCouncilSeverity(text: string): CouncilCellSeverity {
  const sample = normalizeCouncilNegationSample(text, 600).toLowerCase();
  const leadTag =
    /^\W*(p[0-3]|blocker|blocking|critical|major|risk|warning|minor|nit|note|info|pass)\b/u.exec(
      sample,
    )?.[1];
  const tagged = readSeverityValue(leadTag);
  if (tagged !== null) return tagged;
  const cleanedNegated = stripNegatedCouncilIssues(sample);
  const cleaned = cleanedNegated.replace(NON_BLOCKING_PATTERN, " ");
  const negation = hasNegatedCouncilApprovalOrPass(cleaned);
  if (negation.disapproval || negation.negatedPass) return "blocker";
  if (/\b(?:blockers?|blocking|critical|must[- ]fix|p0|severe)\b/u.test(cleaned)) return "blocker";
  if (
    /\b(?:major|p1|high[- ](?:priority|severity)|significant|incorrect|broken|regression)\b/u.test(
      cleaned,
    )
  ) {
    return "major";
  }
  if (
    /\b(?:risks?|risky|fragile|race condition|unsafe|data loss|memory leak|regression risk)\b/u.test(
      cleaned,
    )
  ) {
    return "risk";
  }
  if (/\b(?:minor|nits?|nitpick|p2|low[- ]priority|typo|cosmetic)\b/u.test(cleaned)) return "minor";
  const positiveCleaned = stripNegatedCouncilPositives(cleaned);
  if (
    (cleanedNegated !== sample && positiveCleaned === cleaned) ||
    /\b(?:lgtm|looks good|looks correct|all good|no action|passes|passed|verified)\b/u.test(
      positiveCleaned,
    )
  ) {
    return "pass";
  }
  return "note";
}

type FieldKind = "location" | "evidence" | "impact" | "fix" | "issue" | "severity" | "risk" | "aux";

const FIELD_KINDS: ReadonlyMap<string, FieldKind> = new Map(
  (
    [
      [
        "location",
        "location|locations|location s|file|files|file s|file line|path|where|line|lines",
      ],
      [
        "evidence",
        "evidence|proof|observed|root cause|cause|why|reasoning|rationale|detail|details|repro|reproduction|steps to reproduce|example|code",
      ],
      ["impact", "impact|user impact|operator impact|consequence|effect|failure scenario|scenario"],
      [
        "fix",
        "fix|concrete fix|suggested fix|proposed fix|recommended fix|recommendation|remediation|suggestion|resolution|solution",
      ],
      ["issue", "issue|problem|description|finding|defect"],
      ["severity", "severity|priority"],
      ["risk", "risk|risks"],
      ["aux", "scope|component|area|category|type|confidence|effort|verification|test|tests|owner"],
    ] as const
  ).flatMap(([kind, names]) => names.split("|").map((name) => [name, kind] as const)),
);
// Only these prove a list is one finding's metadata; the others also occur as ordinary topics.
const STRONG_FIELDS: ReadonlySet<FieldKind> = new Set(["location", "evidence", "impact", "fix"]);
const FIELD_ORDER: ReadonlyArray<FieldKind> = [
  "issue",
  "impact",
  "evidence",
  "fix",
  "risk",
  "aux",
  "location",
  "severity",
];

interface MetadataField {
  readonly kind: FieldKind;
  readonly label: string;
  readonly value: string;
  readonly emphasized: boolean;
}

/** Reads `**Location**: x`, `**Evidence:** x` or `Impact: x`. */
function readField(raw: string): MetadataField | null {
  const emphasized =
    /^(?:[*_]{1,3}|`)([^*_`:]{2,40}?)\s*:?\s*(?:[*_]{1,3}|`)\s*[:–—-]*\s*(.*)$/u.exec(raw);
  const match = emphasized ?? /^([A-Za-z][A-Za-z /()-]{1,30}?)\s*:(?:\s+(.*))?$/u.exec(raw);
  if (!match?.[1]) return null;
  const label = match[1].trim();
  const kind = FIELD_KINDS.get(
    label
      .toLowerCase()
      .replace(/[^a-z]+/gu, " ")
      .trim(),
  );
  return kind === undefined
    ? null
    : { kind, label, value: (match[2] ?? "").trim(), emphasized: emphasized !== null };
}

function isStrongField(raw: string): boolean {
  const field = readField(raw);
  return field !== null && STRONG_FIELDS.has(field.kind);
}

type HeadingRole =
  | { readonly kind: "verdict" | "summary" | "generic" | "topic" }
  | { readonly kind: "bucket"; readonly severity: CouncilCellSeverity | null };

const SUMMARY_KEYS = new Set([
  "summary",
  "overview",
  "tl dr",
  "tldr",
  "executive summary",
  "context",
  "scope",
  "conclusion",
  "assessment",
  "overall assessment",
  "recommendation",
]);
const BUCKET_WORDS: ReadonlyMap<string, CouncilCellSeverity> = new Map([
  ["blocker", "blocker"],
  ["blockers", "blocker"],
  ["blocking", "blocker"],
  ["critical", "blocker"],
  ["p0", "blocker"],
  ["major", "major"],
  ["majors", "major"],
  ["p1", "major"],
  ["significant", "major"],
  ["risk", "risk"],
  ["risks", "risk"],
  ["concern", "risk"],
  ["concerns", "risk"],
  ["warning", "risk"],
  ["warnings", "risk"],
  ["minor", "minor"],
  ["minors", "minor"],
  ["nit", "minor"],
  ["nits", "minor"],
  ["nitpick", "minor"],
  ["nitpicks", "minor"],
  ["p2", "minor"],
  ["p3", "note"],
  ["note", "note"],
  ["notes", "note"],
  ["observations", "note"],
  ["suggestions", "note"],
  ["recommendations", "note"],
  ["strengths", "pass"],
  ["positives", "pass"],
]);
const NEUTRAL_BUCKET_WORDS = new Set(["findings", "finding", "issues", "issue", "problems"]);
const BUCKET_FILLER_WORDS = new Set([
  ...NEUTRAL_BUCKET_WORDS,
  ..."items comments and other open severity priority high low".split(" "),
]);

function classifyHeading(text: string, normalizedKey: string): HeadingRole {
  // `Blockers (must fix before merge)` is still the Blockers section.
  const key = normalizeHeadingKey(text.replace(/\s*\([^()]*\)\s*$/u, "")) || normalizedKey;
  if (key.length === 0) return { kind: "generic" };
  const words = key.split(" ");
  if (
    (words.includes("verdict") && words.length <= 4) ||
    ((words[0] === "decision" || words[0] === "status" || words[0] === "verdict") &&
      (words.length === 1 || matchVerdictToken(text) !== null))
  ) {
    return { kind: "verdict" };
  }
  if (SUMMARY_KEYS.has(key)) return { kind: "summary" };
  if (FIELD_KINDS.has(key) && !BUCKET_WORDS.has(key) && !BUCKET_FILLER_WORDS.has(key)) {
    return { kind: "generic" };
  }
  if (key === "high priority") return { kind: "bucket", severity: "major" };
  if (key === "low priority") return { kind: "bucket", severity: "minor" };
  if (words[0] === "non" && words[1] === "blocking") return { kind: "bucket", severity: "minor" };
  if (/^(?:blockers|majors|minors|nits)$/u.test(words[0]!)) {
    return { kind: "bucket", severity: BUCKET_WORDS.get(words[0]!)! };
  }
  const severity = words.map((word) => BUCKET_WORDS.get(word)).find((value) => value) ?? null;
  const isBucket =
    words.length <= 4 &&
    words.every((word) => BUCKET_WORDS.has(word) || BUCKET_FILLER_WORDS.has(word)) &&
    (severity !== null || words.some((word) => NEUTRAL_BUCKET_WORDS.has(word)));
  return isBucket ? { kind: "bucket", severity } : { kind: "topic" };
}

/** The severity bucket a heading such as `Major findings` or `Risks` stands for. */
export function councilBucketForHeading(headingKey: string): CouncilBucketKey | null {
  const role = classifyHeading(headingKey, headingKey);
  if (role.kind === "summary") return "bucket:summary";
  return role.kind === "bucket" && role.severity !== null ? councilBucketFor(role.severity) : null;
}

interface ListEntry {
  raw: string;
  readonly children: string[];
  code: string | null;
}

interface SectionBody {
  readonly paragraphs: ReadonlyArray<string>;
  readonly entries: ReadonlyArray<ListEntry>;
  readonly code: string | null;
}

function readTableRow(trimmed: string): string | null {
  const cells = trimmed
    .slice(1, trimmed.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => stripInlineMarkdown(cell))
    .filter((cell) => cell.length > 0);
  return cells.every((cell) => /^:?-{2,}:?$/u.test(cell)) ? null : cells.join(": ");
}

const LIST_MARKER = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(\S.*)$/u;

function readBody(lines: ReadonlyArray<ScannedLine>): SectionBody {
  const paragraphs: string[] = [];
  const entries: ListEntry[] = [];
  let code: string | null = null;
  let codeLines: string[] | null = null;
  let paragraph: string[] = [];
  let open: ListEntry | null = null;
  let openIndent = 0;
  let isParagraphField = false;
  let afterBlank = false;
  let tableRows = 0;

  const flushParagraph = () => {
    const text = paragraph.join(" ").replace(/\s+/gu, " ").trim();
    paragraph = [];
    if (text.length > 0) paragraphs.push(text);
  };
  const flushCode = () => {
    if (codeLines !== null && codeLines.length > 0) {
      const clipped = codeLines.slice(0, SNIPPET_MAX_LINES);
      if (codeLines.length > SNIPPET_MAX_LINES) clipped.push("…");
      if (open !== null) open.code ??= clipped.join("\n");
      else code ??= clipped.join("\n");
    }
    codeLines = null;
  };
  const openEntry = (raw: string, indent: number) => {
    flushParagraph();
    open = { raw, children: [], code: null };
    openIndent = indent;
    isParagraphField = false;
    entries.push(open);
  };

  for (const { raw, trimmed, kind } of lines) {
    if (kind !== "text") {
      flushParagraph();
      if (kind === "code") (codeLines ??= []).push(raw);
      else if (codeLines !== null) flushCode();
      continue;
    }
    if (trimmed.length === 0 || /^[-*_]{3,}$/u.test(trimmed)) {
      flushParagraph();
      if (trimmed.length > 0) open = null;
      afterBlank = true;
      continue;
    }
    const wasAfterBlank = afterBlank;
    afterBlank = false;
    if (trimmed.startsWith("|")) {
      flushParagraph();
      open = null;
      tableRows += 1;
      const row = readTableRow(trimmed);
      if (row !== null && tableRows > 1) entries.push({ raw: row, children: [], code: null });
      continue;
    }
    tableRows = 0;
    const indent = raw.length - raw.trimStart().length;
    const current = open as ListEntry | null;
    const listItem = LIST_MARKER.exec(raw)?.[2];
    if (listItem !== undefined) {
      const isFieldValue =
        isParagraphField && readField(listItem) === null && !readBulletLead(listItem).tagged;
      if (current !== null && (isFieldValue || indent >= openIndent + 2)) {
        current.children.push(listItem.trim());
      } else if (indent <= 3) openEntry(listItem.trim(), indent);
      continue;
    }
    const text = trimmed.replace(/^>\s?/u, "");
    // Reports also write metadata as bare `**Location**: x` lines instead of bullets.
    const field = readField(text);
    if (field !== null && (field.emphasized || STRONG_FIELDS.has(field.kind))) {
      if (current !== null && indent >= openIndent + 2) current.children.push(text);
      else {
        openEntry(text, 0);
        isParagraphField = field.value === "";
      }
      continue;
    }
    if (current !== null && wasAfterBlank && indent >= openIndent + 2) {
      current.children.push(text);
      continue;
    }
    const awaitingValue = current !== null && readField(current.raw)?.value === "";
    if (current !== null && (!wasAfterBlank || awaitingValue)) {
      const lastChild = current.children.length - 1;
      if (lastChild >= 0) current.children[lastChild] += ` ${text}`;
      else current.raw += ` ${text}`;
      continue;
    }
    open = null;
    paragraph.push(text);
  }
  flushParagraph();
  flushCode();
  return { paragraphs, entries, code };
}

const LEADING_ANCHOR =
  /^\(?[\w@./-]+\.[a-z]{1,6}(?:[:#]L?\d+(?:-L?\d+)?)?\)?(?:\s*[.,:–—-]+(?=\s|$)|(?=$))\s*/iu;
const TRAILING_ANCHOR = /\s*\([\w@./-]+\.[a-z]{1,6}(?:[:#]L?\d+(?:-L?\d+)?)?\)\s*$/iu;

export function isPathLike(label: string): boolean {
  return !/\s/u.test(label) && (/[/\\]/u.test(label) || /\.[a-z0-9]{1,6}$/iu.test(label));
}

interface BulletLead {
  readonly topic: string | null;
  readonly severity: CouncilCellSeverity | null;
  readonly tagged: boolean;
  readonly rest: string;
}

// `**Topic**: issue`, `` `src/file.ts`: issue `` or `src/file.ts:12 - issue` leads become a topic.
function readBulletLead(raw: string, isTagged = false): BulletLead {
  const outer = peelTags(raw);
  let { severity } = outer;
  let tagged = isTagged || outer.tagged;
  let text = outer.rest;
  const boldTag = /^(\*\*|__)(.+?)\1\s*[:–—·|-]*\s*(.*)$/u.exec(text);
  if (boldTag) {
    const word = readSeverityValue(boldTag[2]!.replace(/[[\]:]/gu, ""));
    const inner = word === null ? peelTags(boldTag[2]!) : null;
    severity ??= word ?? inner!.severity;
    tagged ||= inner?.tagged === true;
    if (word !== null || inner!.rest.length === 0) {
      const nested = readBulletLead(boldTag[3]!, tagged || /^\[?p\d/iu.test(boldTag[2]!));
      return { ...nested, severity: severity ?? nested.severity };
    }
    if (inner!.severity !== null) text = `**${inner!.rest}**: ${boldTag[3]!}`;
  }
  const boldMatch = /^\*\*([^*]{2,160}?)(:?)\*\*\s*([:–—·-]?)\s*(.*)$/u.exec(text);
  const bold =
    boldMatch && (tagged || boldMatch[2] || boldMatch[3] || /^\[.+\]$/u.test(boldMatch[1]!))
      ? [boldMatch[1]!, boldMatch[4]!]
      : null;
  const code = /^`([^`]{2,120})`\s*[:–—·-]\s*(.*)$/u.exec(text);
  const path = /^([\w@./-]+\.[a-z][a-z0-9]{0,5})(?::\d+)?\s*[:–—·-]\s+(.*)$/iu.exec(text);
  const match = bold ?? code?.slice(1) ?? path?.slice(1);
  if (tagged && (match === undefined || (bold === null && isPathLike(match[0]!)))) {
    // Tagged findings are named by what is wrong, not by the file they point at.
    const plain = stripInlineMarkdown(match?.[1] || text);
    const split = /^(.{12,120}?)(?:\s+[–—-]\s+|:\s+)(.+)$/u.exec(plain);
    return split
      ? { topic: split[1]!, severity, tagged, rest: split[2]! }
      : { topic: null, severity, tagged, rest: plain };
  }
  if (match === undefined)
    return { topic: null, severity, tagged, rest: stripInlineMarkdown(text) };
  const lead = stripInlineMarkdown(match[0]!)
    .replace(/^\[|\]$/gu, "")
    .replace(/:$/u, "")
    .trim();
  const rest = stripInlineMarkdown(match[1] ?? "");
  if (rest.length === 0) return { topic: null, severity, tagged, rest: lead };
  return {
    topic: bold ? lead : lead.replace(/:\d+(?::\d+)?$/u, ""),
    severity,
    tagged,
    rest,
  };
}

const TALLY_SEVERITY =
  "(?:p[0-3]|blockers?|blocking|critical|majors?|high|medium|low|risks?|warnings?|minors?|nits?|notes?|info)";
const TALLY_VALUE = "(?:\\d+(?:\\s+(?:findings?|issues?|items?|open))?|none)";
const TALLY_PAIR = `(?:${TALLY_SEVERITY}\\s*(?:[:=\\u2013\\u2014-]\\s*${TALLY_VALUE}|\\(\\d+\\))|\\d+\\s*[×x]?\\s*${TALLY_SEVERITY})`;
const TALLY_SEPARATOR = "\\s*(?:[,;·•|/&+]|\\band\\b)\\s*";
const COUNT_PATTERN = new RegExp(`^${TALLY_VALUE}$`, "iu");
/** `0 | P1: 2 | P2: 1` once its first tag was peeled, or the same row with every tag in place. */
const TALLY_ROW_PATTERN = new RegExp(
  `^(?:${TALLY_VALUE}|${TALLY_PAIR})(?:${TALLY_SEPARATOR}${TALLY_PAIR})*[.]?$`,
  "iu",
);

function isTallyRow(text: string): boolean {
  return TALLY_ROW_PATTERN.test(stripInlineMarkdown(text));
}

/** True for a clearance, also when a remark follows it, as in `None. The seams are safe.` */
function leadsWithClearance(text: string): boolean {
  if (isClearanceClause(text)) return true;
  const first = /^(.*?)(?:[.;!,(–—]|\s-\s)(.*)$/u.exec(text);
  return (
    first !== null &&
    /[a-z]/iu.test(first[1]!) &&
    isNonePlaceholder(first[1]!) &&
    !/\b(?:but|however|except|although|though|unless|aside|apart|besides|other\s+than)\b/iu.test(
      first[2]!,
    )
  );
}

const leadText = (lead: BulletLead) => [lead.topic, lead.rest].filter(Boolean).join(": ");

/** `P1: 2` rows and `P0: none` lines tally findings; they are not findings. */
function isTally(lead: BulletLead): boolean {
  return isTallyRow(leadText(lead)) || leadsWithClearance(leadText(lead));
}

interface GroupedEntries {
  /** Metadata that belongs to the enclosing heading. */
  readonly own: ReadonlyArray<string>;
  readonly ownCode: string | null;
  readonly findings: ReadonlyArray<ListEntry>;
}

/** Attaches flat metadata bullets to the finding above them, or to the heading when none is. */
function groupEntries(
  entries: ReadonlyArray<ListEntry>,
  headingIsFinding: boolean,
): GroupedEntries {
  const flat = entries.flatMap((entry): ReadonlyArray<ListEntry> => {
    const nestsFindings = entry.children.some(
      (child) => readField(child) === null && readBulletLead(child).tagged,
    );
    return nestsFindings
      ? entry.children.map((raw) => ({ raw, children: [], code: null }))
      : [{ ...entry, children: [...entry.children] }];
  });
  const own: string[] = [];
  let ownCode: string | null = null;
  const findings: ListEntry[] = [];
  const hasStrongLead = flat.some((entry) => isStrongField(entry.raw));
  for (const entry of flat) {
    const field = readField(entry.raw);
    const current = findings.at(-1);
    const belongs =
      field !== null &&
      (STRONG_FIELDS.has(field.kind) ||
        ((field.kind !== "risk" || field.emphasized) &&
          (current === undefined
            ? headingIsFinding || hasStrongLead
            : readBulletLead(current.raw).tagged || current.children.some(isStrongField))));
    if (!belongs) {
      findings.push(entry);
    } else if (current !== undefined) {
      current.children.push(...metadataLines(entry));
      current.code ??= entry.code;
    } else {
      own.push(...metadataLines(entry));
      ownCode ??= entry.code;
    }
  }
  return { own, ownCode, findings };
}

/** Folds a list under `**Evidence**:` into that field instead of leaving it as loose bullets. */
function metadataLines({ raw, children }: ListEntry): ReadonlyArray<string> {
  return readField(raw)?.value === "" && !children.some((child) => readField(child) !== null)
    ? [[raw, children.join("; ")].filter(Boolean).join(" ")]
    : [raw, ...children];
}

/** Lists the findings of an untitled section; metadata without a title starts one record each. */
function findingEntries({ entries, paragraphs, code }: SectionBody): ReadonlyArray<ListEntry> {
  const { own, ownCode, findings } = groupEntries(entries, false);
  const records: string[][] = [];
  let seen = new Set<FieldKind>();
  for (const line of own) {
    const kind = readField(line)?.kind;
    if (records.length === 0 || (kind !== undefined && kind !== "aux" && seen.has(kind))) {
      records.push([]);
      seen = new Set();
    }
    if (kind !== undefined) seen.add(kind);
    records.at(-1)!.push(line);
  }
  const intro = records.length === 1 ? paragraphs.join(" ") : "";
  return [
    ...records.map((lines): ListEntry => {
      const pick = (...kinds: ReadonlyArray<FieldKind>) =>
        lines.find((line) => kinds.includes(readField(line)?.kind ?? "aux"));
      const named = pick("issue") ?? pick("impact", "evidence", "fix") ?? lines[0]!;
      return {
        raw: intro || readField(named)?.value || named,
        children: lines.filter((line) => intro !== "" || line !== named),
        code: ownCode ?? code,
      };
    }),
    ...findings,
  ];
}

interface FindingDraft {
  readonly title: string | null;
  readonly sectionLabel?: string | null;
  readonly statedSeverity: CouncilCellSeverity | null;
  readonly bucketSeverity: CouncilCellSeverity | null;
  readonly tagged: boolean;
  /** What the seat said about the finding, without its title. */
  readonly prose: string;
  readonly metadata: ReadonlyArray<string>;
  readonly anchorSources: ReadonlyArray<string>;
  readonly code: string | null;
  readonly sourceHeadingKey: string | null;
}

function buildFinding(draft: FindingDraft): CouncilReportItem {
  const fields: MetadataField[] = [];
  const extras: string[] = [];
  for (const raw of draft.metadata) {
    const field = readField(raw);
    if (field === null) extras.push(stripInlineMarkdown(raw));
    else if (field.value.length > 0) fields.push(field);
  }
  const ordered = fields
    .toSorted((left, right) => FIELD_ORDER.indexOf(left.kind) - FIELD_ORDER.indexOf(right.kind))
    .map((field) => ({ ...field, value: stripInlineMarkdown(field.value) }));
  const structured = draft.title !== null && (draft.tagged || draft.metadata.some(isStrongField));
  const title = structured ? draft.title!.replace(TRAILING_ANCHOR, "") || draft.title : draft.title;
  const prose = structured ? draft.prose.replace(LEADING_ANCHOR, "") : draft.prose;
  const leadField = ordered.find(({ kind }) => /^(?:issue|impact|evidence)$/u.test(kind));
  const lead = prose || (leadField?.value ?? extras[0] ?? "");
  const body = [title, prose, ...ordered.map(({ value }) => value), ...extras]
    .filter(Boolean)
    .join(" ");

  const severityField = ordered.find(({ kind }) => kind === "severity")?.value;
  const stated =
    draft.statedSeverity ??
    (severityField === undefined
      ? null
      : (peelTags(severityField).severity ??
        readSeverityValue(/[a-z0-9]+/iu.exec(severityField)?.[0])));
  const contradictsBucket = draft.bucketSeverity === "blocker" && deniesBlocking(body);
  const bucket = contradictsBucket ? null : draft.bucketSeverity;
  const cleared = stated === null && isClearanceClause(prose || body);

  const location = fields.find(({ kind }) => kind === "location")?.value;
  let fileAnchor: ParsedFileAnchor | null = null;
  for (const source of [location, ...draft.anchorSources, ...draft.metadata]) {
    fileAnchor ??= source === undefined ? null : extractFileAnchor(source);
  }
  const headline = clipWordSafe(firstSentence(lead || title || ""), LABEL_MAX_CHARS);
  const detail = structured
    ? [
        lead,
        ...ordered
          .filter((field) => prose !== "" || field !== leadField)
          .map(({ label, value }) => `${label}: ${clipWordSafe(value, ITEM_MAX_CHARS)}`),
        ...extras.filter((extra) => extra !== lead).map((extra) => `- ${extra}`),
      ]
    : [
        clipWordSafe(prose, 220),
        ...extras.slice(0, 3).map((extra) => `- ${clipWordSafe(extra, ITEM_MAX_CHARS)}`),
        extras.length > 3 ? `+${extras.length - 3} more` : "",
      ];
  return {
    topicLabel: title,
    sectionLabel: draft.sectionLabel ?? null,
    fileAnchor,
    severity: cleared ? "pass" : (stated ?? bucket ?? inferCouncilSeverity(body)),
    explicit:
      !cleared &&
      (stated !== null || bucket === "blocker" || bucket === "major" || bucket === "minor"),
    structured,
    headline,
    detail:
      clipWordSafe(
        detail.filter(Boolean).join("\n"),
        structured ? STRUCTURED_EXCERPT_MAX_CHARS : EXCERPT_MAX_CHARS,
      ) || null,
    codeSnippet: draft.code,
    sourceHeadingKey: draft.sourceHeadingKey,
    text: [title, lead === title ? "" : lead].filter(Boolean).join(": "),
  };
}

interface EntryContext {
  readonly sectionLabel: string | null;
  readonly severity: CouncilCellSeverity | null;
  readonly sourceHeadingKey: string | null;
  /** Topic sections name every bullet; severity buckets keep untitled ones anonymous. */
  readonly nameUntitled: boolean;
}

function findingFromEntry(entry: ListEntry, lead: BulletLead, context: EntryContext) {
  const structured = lead.tagged || entry.children.some(isStrongField);
  const named =
    lead.topic ?? (structured || context.nameUntitled ? firstSentence(lead.rest) : null);
  const title = named === null ? null : clipWordSafe(stripOrdinalPrefix(named), LABEL_MAX_CHARS);
  return buildFinding({
    title,
    sectionLabel: context.sectionLabel,
    statedSeverity: lead.severity,
    bucketSeverity: context.severity,
    tagged: lead.tagged,
    prose: structured && lead.topic === null && lead.rest === named ? "" : lead.rest,
    metadata: entry.children,
    anchorSources: [entry.raw, ...(context.sectionLabel === null ? [] : [context.sectionLabel])],
    code: entry.code,
    sourceHeadingKey: context.sourceHeadingKey,
  });
}

interface ReportSection {
  readonly heading: MarkdownHeadingAnchor | null;
  /** Nearest real heading, which the raw columns can scroll to. */
  readonly sourceHeadingKey: string | null;
  readonly lines: ScannedLine[];
}

const BOLD_SECTION_LEVEL = 7;
const BOLD_FINDING_LEVEL = 8;

/** Reads `**Blockers**`, `**[P1] Title**` or `[P1] Title` lines that stand in for a heading. */
function readBoldHeading(
  lines: ReadonlyArray<ScannedLine>,
  index: number,
): { readonly heading: MarkdownHeadingAnchor; readonly trailing: string } | null {
  const { trimmed } = lines[index]!;
  if (!/^(?:\*\*|__|`?\[|p[0-3]\b)/iu.test(trimmed) || readField(trimmed) !== null) return null;
  const toHeading = (text: string, level: number, trailing = "") => ({
    heading: { id: "", normalizedKey: normalizeHeadingKey(text), text, level },
    trailing,
  });
  const standalone = /^(\*\*|__)([^*]+?)\1\s*:?$/u.exec(trimmed)?.[2];
  if (standalone !== undefined) {
    const text = stripInlineMarkdown(standalone).replace(/:$/u, "");
    const peeled = peelTags(text);
    if (peeled.severity !== null && isTally(readBulletLead(text))) {
      // `**P1: 2**` heads the bullets below it; a full tally or `**P0: none**` heads nothing.
      return COUNT_PATTERN.test(peeled.rest) && !isNonePlaceholder(peeled.rest)
        ? toHeading(text, BOLD_SECTION_LEVEL)
        : null;
    }
    const role = classifyHeading(text, normalizeHeadingKey(text));
    if (role.kind !== "topic" && role.kind !== "generic")
      return toHeading(text, BOLD_SECTION_LEVEL);
    if (peeled.severity !== null) return toHeading(text, BOLD_FINDING_LEVEL);
    const next = lines.slice(index + 1).find((line) => line.trimmed.length > 0)?.trimmed ?? "";
    return isStrongField(LIST_MARKER.exec(next)?.[2] ?? next)
      ? toHeading(text, BOLD_FINDING_LEVEL)
      : null;
  }
  const lead = readBulletLead(trimmed);
  if (lead.severity === null || lead.severity === "pass" || isTally(lead)) return null;
  const tag = SEVERITY_TAGS[lead.severity];
  return lead.topic === null
    ? toHeading(`[${tag}] ${lead.rest}`, BOLD_FINDING_LEVEL)
    : toHeading(`[${tag}] ${lead.topic}`, BOLD_FINDING_LEVEL, lead.rest);
}

const SEVERITY_TAGS: Readonly<Record<CouncilCellSeverity, string>> = {
  blocker: "P0",
  major: "P1",
  risk: "RISK",
  minor: "P2",
  note: "P3",
  pass: "PASS",
  na: "NOTE",
};

function splitSections(lines: ReadonlyArray<ScannedLine>): ReadonlyArray<ReportSection> {
  const sections: ReportSection[] = [{ heading: null, sourceHeadingKey: null, lines: [] }];
  let sourceHeadingKey: string | null = null;
  for (const [index, line] of lines.entries()) {
    if (line.heading !== null) {
      if (line.heading.level <= MAX_ANCHOR_LEVEL) sourceHeadingKey = line.heading.normalizedKey;
      sections.push({ heading: line.heading, sourceHeadingKey, lines: [] });
      continue;
    }
    const bold = line.kind === "text" ? readBoldHeading(lines, index) : null;
    if (bold === null) {
      sections.at(-1)!.lines.push(line);
      continue;
    }
    const { trailing } = bold;
    sections.push({
      heading: bold.heading,
      sourceHeadingKey,
      lines:
        trailing.length > 0
          ? [{ raw: trailing, trimmed: trailing, kind: "text", heading: null }]
          : [],
    });
  }
  return sections;
}

interface OpenTopic {
  readonly title: string;
  readonly severity: CouncilCellSeverity | null;
  readonly tagged: boolean;
  readonly rawLabel: string;
  readonly sourceHeadingKey: string | null;
  readonly level: number;
  readonly isContainer: boolean;
  readonly lines: ScannedLine[];
}

function readItems(lines: ReadonlyArray<ScannedLine>, verdict: CouncilVerdictToken | null) {
  const sections = splitSections(lines);
  const headingCount = lines.filter((line) => line.heading !== null).length;
  const items: CouncilReportItem[] = [];
  const bucketClearances = new Map<CouncilBucketKey, CouncilBucketClearance>();
  // Findings listed outside any findings section; used only when the report has no other.
  const looseStated: CouncilReportItem[] = [];
  const loosePlain: CouncilReportItem[] = [];
  const reportedCounts = { blocker: 0, major: 0, minor: 0 };
  let summary: string | null = null;
  let bucket: { readonly severity: CouncilCellSeverity | null; readonly level: number } | null =
    null;
  let topic: OpenTopic | null = null;
  let seenHeading = false;

  const clearBucket = (severity: CouncilCellSeverity, text: string, key: string | null) => {
    const target = councilBucketFor(severity);
    if (bucketClearances.has(target)) return;
    const none = isNonePlaceholder(text);
    bucketClearances.set(target, {
      label: none ? "None found" : (truncatePreview(firstSentence(text), LABEL_MAX_CHARS) ?? ""),
      excerpt: none ? "" : (truncatePreview(text, EXCERPT_MAX_CHARS) ?? ""),
      sourceHeadingKey: key,
    });
  };

  const collectLoose = (body: SectionBody, key: string | null, includePlain: boolean) => {
    for (const entry of findingEntries(body)) {
      const lead = readBulletLead(entry.raw);
      if (lead.rest.length === 0 || isTally(lead)) continue;
      const item = findingFromEntry(entry, lead, {
        sectionLabel: null,
        severity: null,
        sourceHeadingKey: key,
        nameUntitled: true,
      });
      if (lead.severity !== null || item.structured) looseStated.push(item);
      else if (includePlain) loosePlain.push(item);
    }
  };

  const flushTopic = () => {
    if (topic === null) return;
    const { title, severity, tagged, rawLabel, sourceHeadingKey, isContainer } = topic;
    const body = readBody(topic.lines);
    topic = null;
    if (body.paragraphs.length === 0 && body.entries.length === 0 && isContainer) return;
    if (severity !== null && leadsWithClearance(title)) {
      clearBucket(severity, title, sourceHeadingKey);
      return;
    }
    const bucketSeverity = bucket?.severity ?? null;
    const { own, ownCode, findings: listed } = groupEntries(body.entries, tagged);
    let cleared: string | null = null;
    const isFinding = (raw: string) => {
      const lead = readBulletLead(raw);
      if (lead.severity === null || !isTally(lead)) return true;
      if (leadsWithClearance(leadText(lead))) cleared ??= leadText(lead);
      return false;
    };
    const findings = listed.filter((entry) => isFinding(entry.raw));
    const paragraphs = body.paragraphs.filter(isFinding);
    const leads = findings.map((entry) => readBulletLead(entry.raw));
    const isOneFinding =
      severity !== null ||
      own.length > 0 ||
      findings.length < 2 ||
      (bucketSeverity !== null && !isPathLike(title) && leads.every((lead) => lead.topic === null));
    const nestsFindings = findings.some(
      (entry, index) => leads[index]!.tagged || entry.children.some(isStrongField),
    );
    const prose = paragraphs.map(stripInlineMarkdown).join(" ");
    const onlyTallies =
      severity === null &&
      listed.length + body.paragraphs.length > 0 &&
      findings.length + paragraphs.length + own.length === 0;

    if (nestsFindings || !isOneFinding || onlyTallies) {
      const before = items.length;
      for (const [index, entry] of findings.entries()) {
        const lead = leads[index]!;
        if (lead.rest.length === 0) continue;
        if (lead.severity === null && isClearanceClause(lead.rest)) {
          cleared ??= lead.rest;
          continue;
        }
        items.push(
          findingFromEntry(entry, lead, {
            sectionLabel: title,
            severity: severity ?? bucketSeverity,
            sourceHeadingKey,
            nameUntitled: true,
          }),
        );
      }
      if (items.length > before || cleared === null) return;
      items.push(
        buildFinding({
          title,
          statedSeverity: "pass",
          bucketSeverity: null,
          tagged: false,
          prose: cleared,
          metadata: [],
          anchorSources: [rawLabel],
          code: body.code,
          sourceHeadingKey,
        }),
      );
      return;
    }
    items.push(
      buildFinding({
        title,
        statedSeverity: severity,
        bucketSeverity,
        tagged,
        prose,
        metadata: [...own, ...findings.flatMap((entry) => [entry.raw, ...entry.children])],
        anchorSources: [rawLabel, ...body.paragraphs],
        code: body.code ?? ownCode ?? findings.find((entry) => entry.code !== null)?.code ?? null,
        sourceHeadingKey,
      }),
    );
  };

  const readBucket = (
    severity: CouncilCellSeverity | null,
    section: ReportSection,
    hasChildFindings: boolean,
  ) => {
    const { sourceHeadingKey } = section;
    const body = readBody(section.lines);
    const findings = findingEntries(body);
    const before = items.length;
    let cleared: string | null = null;
    let tallied = 0;
    // An intro sentence above child findings is not a finding of its own.
    const entries =
      findings.length > 0 || hasChildFindings
        ? findings
        : body.paragraphs.map((raw): ListEntry => ({ raw, children: [], code: null }));
    for (const entry of entries) {
      const lead = readBulletLead(entry.raw);
      if (lead.rest.length === 0) continue;
      if (leadsWithClearance(leadText(lead))) {
        if (severity === null && lead.severity !== null) {
          clearBucket(lead.severity, leadText(lead), sourceHeadingKey);
        }
        cleared ??= leadText(lead);
        continue;
      }
      if (isTally(lead)) {
        if (lead.severity === null || lead.severity === severity) {
          tallied += Number.parseInt(leadText(lead), 10) || 0;
        }
        continue;
      }
      items.push(
        findingFromEntry(entry, lead, {
          sectionLabel: null,
          severity,
          sourceHeadingKey,
          nameUntitled: false,
        }),
      );
    }
    if (body.code !== null && items.length > before && items.at(-1)!.codeSnippet === null) {
      items.push({ ...items.pop()!, codeSnippet: body.code });
    }
    if (severity === null || items.length > before) return;
    if (cleared !== null) {
      clearBucket(severity, cleared, sourceHeadingKey);
    } else if (
      !hasChildFindings &&
      (severity === "blocker" || severity === "major" || severity === "minor")
    ) {
      // `## Blockers (3)` without a readable body still reports three blockers.
      const count = Number(/\((\d{1,4})\)\s*$/u.exec(section.heading!.text)?.[1] ?? 0);
      reportedCounts[severity] += count || tallied;
    }
  };

  for (const [index, section] of sections.entries()) {
    const { heading, sourceHeadingKey } = section;
    if (heading === null) {
      const body = readBody(section.lines);
      if (body.paragraphs.length > 0) {
        summary = body.paragraphs.map(stripInlineMarkdown).join(" ");
      }
      collectLoose(body, null, true);
      continue;
    }
    const isTitle = !seenHeading && heading.level === 1 && headingCount > 1;
    seenHeading = true;
    const isPseudo = heading.level >= BOLD_SECTION_LEVEL;
    const peeled = peelTags(heading.text);
    let role = classifyHeading(heading.text, heading.normalizedKey);
    if (peeled.severity !== null && role.kind !== "bucket") {
      const inner = classifyHeading(peeled.rest, normalizeHeadingKey(peeled.rest));
      role =
        peeled.rest.length === 0 || inner.kind === "bucket" || COUNT_PATTERN.test(peeled.rest)
          ? { kind: "bucket", severity: peeled.severity }
          : isTallyRow(peeled.rest)
            ? { kind: "bucket", severity: null }
            : { kind: "topic" };
    } else if (role.kind === "verdict" && bucket !== null && heading.level > bucket.level) {
      role = { kind: "topic" };
    }

    const openTopic = topic as OpenTopic | null;
    if (openTopic !== null && heading.level > openTopic.level && peeled.severity === null) {
      if (role.kind === "generic" || FIELD_KINDS.has(heading.normalizedKey)) {
        const label = `**${heading.text.replace(/[*:]/gu, "")}**:`;
        openTopic.lines.push(
          { raw: label, trimmed: label, kind: "text", heading: null },
          ...section.lines,
        );
        continue;
      }
    }
    flushTopic();
    if (bucket !== null && heading.level <= bucket.level) bucket = null;

    if (isTitle && peeled.severity === null) {
      const body = readBody(section.lines);
      if (body.paragraphs.length > 0) {
        summary ??= body.paragraphs.map(stripInlineMarkdown).join(" ");
      }
      collectLoose(body, sourceHeadingKey, true);
      continue;
    }
    if (role.kind === "verdict" || role.kind === "summary") {
      const body = readBody(section.lines);
      if (role.kind === "summary") {
        const text =
          body.paragraphs.map(stripInlineMarkdown).join(" ") ||
          body.entries.map((entry) => stripInlineMarkdown(entry.raw)).join(" · ");
        if (text.length > 0) summary = text;
      }
      collectLoose(body, sourceHeadingKey, role.kind === "verdict");
      continue;
    }
    const next = sections[index + 1]?.heading;
    const isContainer = next != null && next.level > heading.level;
    if (role.kind === "bucket") {
      bucket = { severity: role.severity, level: heading.level };
      const nextIsField = next != null && FIELD_KINDS.has(next.normalizedKey);
      readBucket(role.severity, section, isContainer && !nextIsField);
      continue;
    }
    topic = {
      title: stripOrdinalPrefix(peeled.rest || heading.text),
      severity: peeled.severity,
      tagged: peeled.severity !== null,
      rawLabel: heading.text,
      sourceHeadingKey: sourceHeadingKey || null,
      level: isPseudo ? BOLD_FINDING_LEVEL : heading.level,
      isContainer,
      lines: [...section.lines],
    };
  }
  flushTopic();
  if (!items.some((item) => item.explicit || item.structured)) items.push(...looseStated);
  if (items.length === 0 && (verdict?.kind === "block" || verdict?.kind === "changes")) {
    items.push(...loosePlain);
  }
  return { items, bucketClearances, summary, reportedCounts };
}

const VERDICT_LABEL =
  /^(?:overall |final |review )?(verdict|decision|status|recommendation)\s*[:—–-]\s*(.+)$/iu;

function readVerdict(lines: ReadonlyArray<ScannedLine>): CouncilVerdictToken | null {
  let awaitingBody = false;
  let nonEmptySeen = 0;
  let sawFinding = false;
  // Heading level of the finding this line sits in; any heading ends a finding listed as a bullet.
  let findingLevel: number | null = null;
  let fallback: CouncilVerdictToken | null = null;
  for (const { trimmed, kind, heading } of lines) {
    if (kind !== "text" || trimmed.length === 0) continue;
    nonEmptySeen += 1;
    const text = heading?.text ?? stripInlineMarkdown(trimmed);
    if (awaitingBody) {
      awaitingBody = false;
      const token = matchVerdictToken(text);
      if (token !== null) return token;
    }
    if (heading !== null && findingLevel !== null && heading.level <= findingLevel) {
      findingLevel = null;
    }
    const untitled = text.replace(/^(?:[-+]|\d+[.)])\s+/u, "");
    if (peelTags(untitled).tagged) {
      sawFinding = true;
      if (!isTally(readBulletLead(untitled))) findingLevel ??= heading?.level ?? Infinity;
    }
    // Finding prose such as "Recommendation: reject stale tokens" is not the seat's verdict.
    const label = VERDICT_LABEL.exec(text);
    if (label && !(findingLevel !== null && label[1]!.toLowerCase() === "recommendation")) {
      const token = matchVerdictToken(label[2]!);
      if (token !== null) return token;
    }
    if (heading !== null) {
      awaitingBody = /^(?:(?:overall |review |final )?verdict|decision)$/u.test(
        heading.normalizedKey,
      );
    } else if (!sawFinding && fallback === null && nonEmptySeen <= 8) {
      fallback = matchVerdictToken(text, true);
    }
  }
  return fallback;
}

function parseReport(markdown: string): ParsedCouncilReport {
  const lines = scanMarkdown(markdown);
  const verdict = readVerdict(lines);
  const { items, bucketClearances, summary, reportedCounts } = readItems(lines, verdict);
  const count = (bucket: CouncilBucketKey) => councilItemsInBucket(items, bucket).length;
  return {
    headings: headingAnchors(lines),
    items,
    bucketClearances,
    summary,
    verdict,
    blockersCount: count("bucket:blockers") + reportedCounts.blocker,
    majorsCount: count("bucket:majors") + reportedCounts.major,
    minorsCount: count("bucket:minor-risks") + reportedCounts.minor,
  };
}

/** Findings whose severity the seat stated, which are the only ones tallied in counts. */
export function councilItemsInBucket(
  items: ReadonlyArray<CouncilReportItem>,
  bucket: CouncilBucketKey,
): ReadonlyArray<CouncilReportItem> {
  return items.filter((item) => item.explicit && councilBucketFor(item.severity) === bucket);
}

const MAX_PARSED_REPORTS = 256;
const MAX_PARSED_CHARS = 4_000_000;
const parsedReports = new Map<string, ParsedCouncilReport>();
let parsedChars = 0;

/**
 * Parses a report once per distinct text. The text itself is the key, so a changed report can
 * never read a stale parse and telemetry ticks never parse again.
 */
export function parseCouncilReport(markdown: string): ParsedCouncilReport {
  const cached = parsedReports.get(markdown);
  if (cached !== undefined) {
    parsedReports.delete(markdown);
    parsedReports.set(markdown, cached);
    return cached;
  }
  const parsed = parseReport(markdown);
  parsedReports.set(markdown, parsed);
  parsedChars += markdown.length;
  for (const oldest of parsedReports.keys()) {
    if (parsedReports.size <= MAX_PARSED_REPORTS && parsedChars <= MAX_PARSED_CHARS) break;
    parsedReports.delete(oldest);
    parsedChars -= oldest.length;
  }
  return parsed;
}

/** Report text is session data: drop it with the other Council caches on auth reset. */
export function clearParsedCouncilReports(): void {
  parsedReports.clear();
  parsedChars = 0;
}

registerSessionTeardown(clearParsedCouncilReports);

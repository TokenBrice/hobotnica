import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import {
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  formatCouncilVerdictLabel,
  hasNegatedBlockClause,
  hasNegatedCouncilApprovalOrPass,
  hasSplitVerdicts,
  isClearanceClause,
  isNonePlaceholder,
  normalizeCouncilNegationSample,
  parseCouncilVerdict,
  readCouncilReview,
  stripNegatedCouncilIssues,
  stripNegatedCouncilPositives,
  type CouncilVerdictSummary,
  type MarkdownHeadingAnchor,
} from "./councilCompareHelpers.ts";
import { resolveRecordedSeatIndex } from "./councilSessionCache.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveProviderIdentityKey, resolveProviderIdentityMeta } from "./providerOptions.ts";
import { resolveTotalTokens } from "./subagentFormat.ts";
import { nonEmptyString, truncatePreview } from "./valueHelpers.ts";

export type CouncilCellSeverity = "blocker" | "major" | "risk" | "minor" | "note" | "pass" | "na";
export type CouncilCellStance = "raised" | "explicit_pass" | "silent";
export type CouncilSignalKind = "converging" | "lone_high" | "lone_low" | "clearance";

export interface CouncilMatrixCell {
  readonly seatKey: string;
  readonly severity: CouncilCellSeverity;
  readonly stance: CouncilCellStance;
  readonly label: string;
  readonly excerpt: string;
  readonly codeSnippet: string | null;
  readonly findingId: string;
  readonly sourceHeadingKey?: string | null | undefined;
  readonly findingLabels?: ReadonlyArray<string> | undefined;
}

export interface CouncilMatrixTopicRow {
  readonly topicKey: string;
  readonly topicLabel: string;
  readonly sectionLabel?: string | null | undefined;
  readonly fileAnchor?: string | null | undefined;
  readonly hasDivergence: boolean;
  readonly highestSeverity: CouncilCellSeverity;
  readonly raisedCount: number;
  readonly explicitPassCount: number;
  readonly silentCount: number;
  readonly activeSeatCount: number;
  readonly signalKind: CouncilSignalKind;
  readonly isLoneHighCrit: boolean;
  readonly uniqueEscalationSeatKey: string | null;
  readonly hasSeveritySplit: boolean;
  readonly cellsBySeatKey: Readonly<Record<string, CouncilMatrixCell>>;
}

export type CouncilSeatExceptionKind = "blocking" | "failed" | "approval" | "attention" | "none";
export type CouncilSeatReportState = "pending" | "missing" | "ready" | "failed";

export interface CouncilMatrixSeat {
  readonly key: string;
  readonly subagentId: string;
  readonly waveId: string;
  readonly seatIndex: number | null;
  readonly title: string;
  readonly providerKey: string;
  readonly providerColorVar: string;
  readonly modelLabel: string | null;
  readonly verdict: CouncilVerdictSummary;
  readonly tokenCount: number | null;
  readonly exceptionKind: CouncilSeatExceptionKind;
  readonly attentionLabel: "Needs input" | "Needs secret" | "Needs You" | "Paused" | null;
  readonly reportState: CouncilSeatReportState;
  readonly hasSubstantiveFinding: boolean;
}

export interface CouncilBlockerTarget {
  readonly seatKey: string;
  readonly subagentId: string;
  readonly seatIndex: number | null;
  readonly seatTitle: string;
  readonly topicKey: string | null;
  readonly topicLabel: string | null;
  readonly findingLabel: string;
  readonly blockersCount: number;
}

export type CouncilRoundOutcome = "hold" | "changes" | "caution" | "approve" | "pending" | "mixed";

export type CouncilConsensusState =
  | "full_consensus"
  | "lone_blocker"
  | "split"
  | "majority"
  | "pending"
  | "insufficient";

export interface CouncilRoundCounts {
  readonly approve: number;
  readonly caution: number;
  readonly changes: number;
  readonly block: number;
  readonly pending: number;
  readonly failed: number;
  readonly ready: number;
  readonly total: number;
}

export interface CouncilRoundSummary {
  readonly outcome: CouncilRoundOutcome;
  readonly consensusState: CouncilConsensusState;
  readonly counts: CouncilRoundCounts;
  readonly loneBlockerSeatKeys: ReadonlyArray<string>;
}

export interface CouncilMatrixData {
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly rows: ReadonlyArray<CouncilMatrixTopicRow>;
  readonly alignedPercent: number;
  readonly splitVerdict: boolean;
  readonly blockerCount: number;
  readonly divergenceCount: number;
  readonly roundSummary: CouncilRoundSummary;
}

export type CouncilFindingDeltaStatus = "resolved" | "persistent" | "new";

export interface CouncilRoundDelta {
  readonly statusByTopicKey: Readonly<Record<string, "persistent" | "new">>;
  readonly resolvedTopics: ReadonlyArray<{
    readonly topicKey: string;
    readonly topicLabel: string;
    readonly previousSeverity: CouncilCellSeverity;
  }>;
  readonly resolvedDeferred: boolean;
  readonly counts: {
    readonly resolved: number;
    readonly persistent: number;
    readonly newCount: number;
  };
}

export interface BuildCouncilMatrixOptions {
  readonly unresolvedSeatCount?: number | undefined;
}

export interface CouncilMatrixInput {
  readonly agent: FleetAgentEntry;
  readonly reportMarkdown: string;
  readonly structuredResult: WireDelegatedStructuredResult | null;
  readonly isLoading?: boolean | undefined;
  readonly needsOperatorAttention?: boolean | undefined;
  readonly statusCode?: string | undefined;
}

const COUNCIL_SEVERITY_ORDER: ReadonlyArray<CouncilCellSeverity> = [
  "blocker",
  "major",
  "risk",
  "minor",
  "note",
  "pass",
  "na",
];

export function formatCouncilSeverityLabel(
  severity: CouncilCellSeverity,
  t: Translator = getT("council"),
): string {
  switch (severity) {
    case "blocker":
      return t("BLOCKER");
    case "major":
      return t("MAJOR");
    case "risk":
      return t("RISK");
    case "minor":
      return t("MINOR");
    case "note":
      return t("NOTE");
    case "pass":
      return t("PASS");
    case "na":
      return t("N/A");
  }
}

export function formatCouncilTopicLabel(
  topicKey: string,
  topicLabel: string,
  t: Translator = getT("council"),
): string {
  switch (topicKey) {
    case "bucket:blockers":
      return t("Blockers");
    case "bucket:majors":
      return t("Major Findings");
    case "bucket:minor-risks":
      return t("Minor & Risks");
    case "bucket:summary":
      return t("Summary");
    default:
      return topicLabel;
  }
}

export function formatCouncilCellLabel(
  cell: CouncilMatrixCell,
  rowTopicKey: string,
  t: Translator = getT("council"),
): string {
  if (cell.severity === "na") {
    switch (cell.label) {
      case "Needs approval":
        return t("Needs approval");
      case "Needs input":
      case "Needs secret":
      case "Needs You":
      case "Paused":
        return t(cell.label);
      case "Still running":
        return t("Still running");
      case "Loading report":
        return t("Loading report");
      case "Seat failed":
        return t("Seat failed");
      case "No report":
        return t("No report");
      case "Not raised":
        return t("Not raised");
      default:
        return cell.label;
    }
  }
  if (cell.severity === "pass" && cell.excerpt.length === 0 && cell.label === "None found") {
    return t("None found");
  }
  if (rowTopicKey === "bucket:summary") {
    return formatCouncilVerdictLabel(cell.label, t);
  }
  return cell.label;
}

export function councilSeverityRank(severity: CouncilCellSeverity): number {
  return COUNCIL_SEVERITY_ORDER.indexOf(severity);
}

function stanceForSeverity(severity: CouncilCellSeverity): CouncilCellStance {
  if (severity === "na") return "silent";
  if (severity === "pass") return "explicit_pass";
  return "raised";
}

// Notes and explicit passes never count as disagreement; silent ("na") cells are excluded from tiers.
const SEVERITY_TIER: Readonly<Record<CouncilCellSeverity, number>> = {
  blocker: 3,
  major: 2,
  risk: 1,
  minor: 1,
  note: 0,
  pass: 0,
  na: 0,
};

const LABEL_MAX_CHARS = 96;
const EXCERPT_MAX_CHARS = 360;
const ITEM_MAX_CHARS = 160;
const SNIPPET_MAX_LINES = 14;
const MAX_ITEMS_PER_CELL = 4;

interface ParsedFileAnchor {
  readonly label: string;
  readonly file: string;
  readonly line: number | null;
}

interface SeatItem {
  readonly topicLabel: string | null;
  readonly sectionLabel?: string | null | undefined;
  readonly fileAnchor?: ParsedFileAnchor | null | undefined;
  readonly severity: CouncilCellSeverity;
  readonly headline: string;
  readonly detail: string | null;
  readonly codeSnippet: string | null;
  readonly sourceHeadingKey: string | null;
}

interface BucketClearance {
  readonly label: string;
  readonly excerpt: string;
  readonly sourceHeadingKey: string | null;
}

interface SeatAnalysis {
  readonly seat: CouncilMatrixSeat;
  readonly agent: FleetAgentEntry;
  readonly isPending: boolean;
  readonly hasReport: boolean;
  readonly items: ReadonlyArray<SeatItem>;
  readonly bucketClearances: ReadonlyMap<BucketKey, BucketClearance>;
  readonly summary: string | null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const text = nonEmptyString(value);
      if (text !== null) return text;
    }
  }
  return null;
}

function stripInline(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function clip(text: string, maxChars: number): string {
  return truncatePreview(text, maxChars) ?? "";
}

/** Word-safe clip that preserves line breaks and avoids slicing words in half. */
function clipWordSafe(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const budget = Math.max(1, maxChars - 1);
  const candidate = trimmed.slice(0, budget);
  const lastSpace = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf("\n"));
  const cut = lastSpace >= Math.floor(budget * 0.65) ? candidate.slice(0, lastSpace) : candidate;
  return `${cut.replace(/[\s,;:-]+$/u, "")}…`;
}

/** Strips leading outline prefixes like "1. ", "2.1) ", or "3 - " for clean display titles. */
function stripOrdinalPrefix(raw: string): string {
  const cleaned = stripInline(raw);
  const stripped = cleaned.replace(/^\d+(?:\.\d+)*[.):-]\s+/u, "").trim();
  return stripped.length > 0 ? stripped : cleaned;
}

const FILE_ANCHOR_PATTERN =
  /\b([A-Za-z0-9_@./-]+\.(?:tsx?|jsx?|css|scss|rs|py|go|sql|json|toml|ya?ml|md|html|sh|vue|svelte|c|cpp|h|hpp|java|rb))(?:[:#L](\d+))?/u;

function extractFileAnchor(text: string): ParsedFileAnchor | null {
  const match = FILE_ANCHOR_PATTERN.exec(text);
  if (!match?.[1]) return null;
  const rawPath = match[1].replace(/^\.\/+/u, "");
  const line = match[2] ? Number(match[2]) : null;
  const validLine = line !== null && Number.isSafeInteger(line) && line > 0 ? line : null;
  const basename = rawPath.split("/").pop() ?? rawPath;
  return {
    label: validLine === null ? basename : `${basename}:${validLine}`,
    file: basename.toLowerCase(),
    line: validLine,
  };
}

export function isHighCriticalitySeverity(severity: CouncilCellSeverity): boolean {
  return severity === "blocker" || severity === "major" || severity === "risk";
}

function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(?:\s|$)/u.exec(text);
  return match?.[1] ?? text;
}

function readSeverityValue(value: unknown): CouncilCellSeverity | null {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "blocker":
    case "blocking":
    case "critical":
    case "p0":
      return "blocker";
    case "major":
    case "high":
    case "p1":
      return "major";
    case "risk":
    case "warning":
    case "medium":
      return "risk";
    case "minor":
    case "nit":
    case "low":
    case "p2":
      return "minor";
    case "note":
    case "info":
    case "suggestion":
      return "note";
    case "pass":
    case "ok":
    case "approve":
      return "pass";
    default:
      return null;
  }
}

const NON_BLOCKING_PATTERN = /\bnon[- ]?block(?:ing|er|ers)?\b/gu;

function inferCouncilSeverity(text: string): CouncilCellSeverity {
  const sample = normalizeCouncilNegationSample(text, 600).toLowerCase();
  const leadTag =
    /^\W*(blocker|blocking|critical|major|risk|warning|minor|nit|note|info|pass)\b/u.exec(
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

type HeadingRole =
  | { readonly kind: "verdict" }
  | { readonly kind: "summary" }
  | { readonly kind: "generic" }
  | { readonly kind: "bucket"; readonly severity: CouncilCellSeverity | null }
  | { readonly kind: "topic" };

const VERDICT_LEAD_WORDS = new Set(["verdict", "decision", "status"]);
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
const GENERIC_SUBHEADING_KEYS = new Set([
  "evidence",
  "fix",
  "suggested fix",
  "proposed fix",
  "details",
  "detail",
  "rationale",
  "impact",
  "reproduction",
  "repro",
  "example",
  "code",
  "why",
]);
const BUCKET_WORDS: Readonly<Record<string, CouncilCellSeverity>> = {
  blocker: "blocker",
  blockers: "blocker",
  blocking: "blocker",
  critical: "blocker",
  p0: "blocker",
  major: "major",
  majors: "major",
  p1: "major",
  significant: "major",
  risk: "risk",
  risks: "risk",
  concern: "risk",
  concerns: "risk",
  warning: "risk",
  warnings: "risk",
  minor: "minor",
  minors: "minor",
  nit: "minor",
  nits: "minor",
  nitpick: "minor",
  nitpicks: "minor",
  p2: "minor",
  note: "note",
  notes: "note",
  observations: "note",
  suggestions: "note",
  recommendations: "note",
  strengths: "pass",
  positives: "pass",
};
const BUCKET_FILLER_WORDS = new Set([
  "findings",
  "finding",
  "issues",
  "issue",
  "items",
  "comments",
  "problems",
  "and",
  "other",
  "open",
  "severity",
  "priority",
  "high",
  "low",
]);
const NEUTRAL_BUCKET_HEAD_WORDS = new Set(["findings", "finding", "issues", "issue", "problems"]);

function classifyHeading(normalizedKey: string): HeadingRole {
  if (normalizedKey.length === 0) return { kind: "generic" };
  const words = normalizedKey.split(" ");
  if (VERDICT_LEAD_WORDS.has(words[0]!) || words.includes("verdict")) return { kind: "verdict" };
  if (SUMMARY_KEYS.has(normalizedKey)) return { kind: "summary" };
  if (GENERIC_SUBHEADING_KEYS.has(normalizedKey)) return { kind: "generic" };
  if (normalizedKey === "high priority") return { kind: "bucket", severity: "major" };
  if (normalizedKey === "low priority") return { kind: "bucket", severity: "minor" };
  if (words.length <= 4) {
    let severity: CouncilCellSeverity | null = null;
    let allBucketWords = true;
    let hasNeutralHead = false;
    for (const word of words) {
      const mapped = BUCKET_WORDS[word];
      if (mapped !== undefined) {
        severity ??= mapped;
      } else if (BUCKET_FILLER_WORDS.has(word)) {
        if (NEUTRAL_BUCKET_HEAD_WORDS.has(word)) hasNeutralHead = true;
      } else {
        allBucketWords = false;
        break;
      }
    }
    if (allBucketWords && (severity !== null || hasNeutralHead)) {
      return { kind: "bucket", severity };
    }
  }
  return { kind: "topic" };
}

interface FenceMarker {
  readonly char: string;
  readonly length: number;
}

function readFenceMarker(trimmed: string): FenceMarker | null {
  const match = /^(`{3,}|~{3,})/u.exec(trimmed);
  return match?.[1] ? { char: match[1][0]!, length: match[1].length } : null;
}

interface MarkdownSection {
  readonly heading: MarkdownHeadingAnchor | null;
  readonly lines: string[];
}

function splitMarkdownSections(markdown: string): ReadonlyArray<MarkdownSection> {
  const sections: MarkdownSection[] = [{ heading: null, lines: [] }];
  let fence: FenceMarker | null = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const marker = readFenceMarker(trimmed);
    const current = sections[sections.length - 1]!;
    if (fence !== null) {
      current.lines.push(line);
      if (
        marker !== null &&
        marker.char === fence.char &&
        marker.length >= fence.length &&
        trimmed.slice(marker.length).trim().length === 0
      ) {
        fence = null;
      }
      continue;
    }
    if (marker !== null) {
      fence = marker;
      current.lines.push(line);
      continue;
    }
    const heading = extractMarkdownHeadings(line)[0];
    if (heading !== undefined) {
      sections.push({ heading, lines: [] });
    } else {
      current.lines.push(line);
    }
  }
  return sections;
}

interface SectionBody {
  readonly prose: string;
  readonly rawProseParagraphs: ReadonlyArray<string>;
  readonly listItems: ReadonlyArray<string>;
  readonly rawListItems: ReadonlyArray<string>;
  readonly codeSnippet: string | null;
}

function readListItem(line: string): string | null {
  if (line.length - line.trimStart().length > 2) return null;
  const trimmed = line.trimStart();
  const bullet = /^[-*+]\s+(.+)$/u.exec(trimmed);
  if (bullet?.[1]) return bullet[1].trim();
  return /^\d+[.)]\s+(.+)$/u.exec(trimmed)?.[1]?.trim() ?? null;
}

function readTableRow(trimmed: string): string | null {
  if (!trimmed.startsWith("|")) return null;
  const cells = trimmed
    .slice(1, trimmed.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => stripInline(cell))
    .filter((cell) => cell.length > 0);
  if (cells.every((cell) => /^:?-{2,}:?$/u.test(cell))) return null;
  return cells.join(": ");
}

function readSectionBody(lines: ReadonlyArray<string>): SectionBody {
  const prose: string[] = [];
  const rawProseParagraphs: string[] = [];
  let currentRawParagraph: string[] = [];
  const listItems: string[] = [];
  const rawListItems: string[] = [];
  let codeSnippet: string | null = null;
  let codeLines: string[] | null = null;
  let fence: FenceMarker | null = null;
  let tableRowIndex = 0;

  const flushRawParagraph = () => {
    if (currentRawParagraph.length === 0) return;
    const joined = currentRawParagraph.join(" ").replace(/\s+/gu, " ").trim();
    currentRawParagraph = [];
    if (joined.length > 0) rawProseParagraphs.push(joined);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const marker = readFenceMarker(trimmed);
    if (fence !== null) {
      if (
        marker !== null &&
        marker.char === fence.char &&
        marker.length >= fence.length &&
        trimmed.slice(marker.length).trim().length === 0
      ) {
        fence = null;
        if (codeSnippet === null && codeLines !== null && codeLines.length > 0) {
          const clipped = codeLines.slice(0, SNIPPET_MAX_LINES);
          if (codeLines.length > SNIPPET_MAX_LINES) clipped.push("…");
          codeSnippet = clipped.join("\n");
        }
        codeLines = null;
      } else {
        codeLines?.push(line);
      }
      continue;
    }
    if (marker !== null) {
      flushRawParagraph();
      fence = marker;
      codeLines = codeSnippet === null ? [] : null;
      continue;
    }
    if (trimmed.length === 0 || /^[-*_]{3,}$/u.test(trimmed)) {
      flushRawParagraph();
      continue;
    }
    if (trimmed.startsWith("|")) {
      flushRawParagraph();
      tableRowIndex += 1;
      const row = readTableRow(trimmed);
      if (row !== null && tableRowIndex > 1) {
        listItems.push(row);
        rawListItems.push(row);
      }
      continue;
    }
    tableRowIndex = 0;
    const item = readListItem(line);
    if (item !== null) {
      flushRawParagraph();
      rawListItems.push(item);
      listItems.push(stripInline(item));
      continue;
    }
    if (/^\s{3,}(?:[-*+]|\d+[.)])\s/u.test(line)) continue;
    const unquoted = trimmed.replace(/^>\s?/u, "");
    currentRawParagraph.push(unquoted);
    prose.push(stripInline(unquoted));
  }
  flushRawParagraph();

  return {
    prose: prose.join(" ").replace(/\s+/gu, " ").trim(),
    rawProseParagraphs,
    listItems,
    rawListItems,
    codeSnippet,
  };
}

function distillExcerpt(body: SectionBody): string {
  const parts: string[] = [];
  if (body.prose.length > 0) parts.push(clipWordSafe(body.prose, 220));
  for (const item of body.listItems.slice(0, 3))
    parts.push(`- ${clipWordSafe(item, ITEM_MAX_CHARS)}`);
  if (body.listItems.length > 3) parts.push(`+${body.listItems.length - 3} more`);
  return clipWordSafe(parts.join("\n"), EXCERPT_MAX_CHARS);
}

function isPathLike(label: string): boolean {
  return !/\s/u.test(label) && (/[/\\]/u.test(label) || /\.[a-z0-9]{1,6}$/iu.test(label));
}

// `**Topic**: issue`, `` `src/file.ts`: issue `` or `src/file.ts:12 - issue` leads become a topic.
function readBulletLead(rawItem: string): {
  readonly topic: string | null;
  readonly severity: CouncilCellSeverity | null;
  readonly rest: string;
} {
  const boldMatch = /^\*\*([^*]{2,80}?)(:?)\*\*\s*([:\-·]?)\s*(.*)$/u.exec(rawItem);
  const bold =
    boldMatch && (boldMatch[2] || boldMatch[3] || /^\[.+\]$/u.test(boldMatch[1] ?? ""))
      ? [boldMatch[0], boldMatch[1], boldMatch[4]]
      : null;
  const code = /^`([^`]{2,120})`\s*[:\-·]\s*(.*)$/u.exec(rawItem);
  const path = /^([\w@./-]+\.[a-z][a-z0-9]{0,5})(?::\d+)?\s*[:\-·]\s+(.*)$/iu.exec(rawItem);
  const match = bold ?? code ?? path;
  if (!match?.[1]) return { topic: null, severity: null, rest: stripInline(rawItem) };
  const lead = stripInline(match[1])
    .replace(/^\[|\]$/gu, "")
    .replace(/:$/u, "")
    .trim();
  const rest = stripInline(match[2] ?? "");
  const leadSeverity = readSeverityValue(lead);
  if (leadSeverity !== null) return { topic: null, severity: leadSeverity, rest };
  if (rest.length === 0) return { topic: null, severity: null, rest: lead };
  const topic = code || path ? lead.replace(/:\d+(?::\d+)?$/u, "") : lead;
  return { topic, severity: null, rest };
}

function readMarkdownItems(markdown: string): {
  readonly items: ReadonlyArray<SeatItem>;
  readonly bucketClearances: ReadonlyMap<BucketKey, BucketClearance>;
  readonly summary: string | null;
} {
  const sections = splitMarkdownSections(markdown);
  const headingCount = sections.filter((section) => section.heading !== null).length;
  const items: SeatItem[] = [];
  const bucketClearances = new Map<BucketKey, BucketClearance>();
  let summary: string | null = null;
  let bucket: {
    readonly severity: CouncilCellSeverity | null;
    readonly level: number;
    readonly headingKey: string;
  } | null = null;
  let topic: {
    readonly label: string;
    readonly headingKey: string;
    readonly level: number;
    lines: string[];
  } | null = null;
  let seenHeading = false;

  const flushTopic = () => {
    if (topic === null) return;
    const body = readSectionBody(topic.lines);
    const cleanSectionLabel = stripOrdinalPrefix(topic.label);

    // Split multi-bullet topic sections into individual findings while retaining section provenance.
    if (body.rawListItems.length >= 2) {
      let emittedCount = 0;
      let sawClearanceBullet = false;
      for (const rawItem of body.rawListItems) {
        const lead = readBulletLead(rawItem);
        const plain = stripInline(rawItem);
        if (plain.length === 0) continue;
        if (isClearanceClause(lead.rest || plain)) {
          sawClearanceBullet = true;
          continue;
        }
        const findingTitle =
          lead.topic !== null
            ? stripOrdinalPrefix(lead.topic)
            : clipWordSafe(stripOrdinalPrefix(firstSentence(lead.rest || plain)), LABEL_MAX_CHARS);
        if (findingTitle.length === 0) continue;
        const bulletText =
          lead.topic !== null ? `${findingTitle}: ${lead.rest}` : lead.rest || plain;
        const severity =
          lead.severity ??
          (bucket?.severity === "blocker" && hasNegatedBlockClause(bulletText)
            ? inferCouncilSeverity(bulletText)
            : (bucket?.severity ?? inferCouncilSeverity(bulletText)));
        const anchor = extractFileAnchor(rawItem) ?? extractFileAnchor(topic.label);
        const headlineText = lead.rest.length > 0 ? firstSentence(lead.rest) : findingTitle;
        items.push({
          topicLabel: findingTitle,
          sectionLabel: cleanSectionLabel,
          fileAnchor: anchor,
          severity,
          headline: clipWordSafe(headlineText, LABEL_MAX_CHARS),
          detail: clipWordSafe(lead.rest.length > 0 ? lead.rest : plain, EXCERPT_MAX_CHARS),
          codeSnippet: emittedCount === 0 ? body.codeSnippet : null,
          sourceHeadingKey: topic.headingKey || null,
        });
        emittedCount += 1;
      }
      if (emittedCount > 0) {
        topic = null;
        return;
      }
      if (sawClearanceBullet) {
        items.push({
          topicLabel: cleanSectionLabel,
          fileAnchor: extractFileAnchor(topic.label),
          severity: "pass",
          headline: clipWordSafe(body.listItems[0] ?? cleanSectionLabel, LABEL_MAX_CHARS),
          detail: distillExcerpt(body) || null,
          codeSnippet: body.codeSnippet,
          sourceHeadingKey: topic.headingKey || null,
        });
        topic = null;
        return;
      }
    }

    const lead = body.prose.length > 0 ? firstSentence(body.prose) : (body.listItems[0] ?? "");
    const bodyText = [body.prose, ...body.listItems].filter((part) => part.length > 0).join(" ");
    const severity =
      bodyText.length > 0 && isClearanceClause(bodyText)
        ? "pass"
        : bucket?.severity === "blocker" && bodyText.length > 0 && hasNegatedBlockClause(bodyText)
          ? inferCouncilSeverity(`${cleanSectionLabel} ${bodyText}`)
          : (bucket?.severity ?? inferCouncilSeverity(`${cleanSectionLabel} ${bodyText}`));
    items.push({
      topicLabel: cleanSectionLabel,
      fileAnchor: extractFileAnchor(`${topic.label} ${bodyText}`),
      severity,
      headline: clipWordSafe(lead.length > 0 ? lead : cleanSectionLabel, LABEL_MAX_CHARS),
      detail: distillExcerpt(body) || null,
      codeSnippet: body.codeSnippet,
      sourceHeadingKey: topic.headingKey || null,
    });
    topic = null;
  };

  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const section = sections[sectionIndex]!;
    const nextSection = sections[sectionIndex + 1];
    const { heading } = section;
    if (heading === null) {
      const body = readSectionBody(section.lines);
      if (body.prose.length > 0) summary = body.prose;
      continue;
    }
    const isTitle = !seenHeading && heading.level === 1 && headingCount > 1;
    seenHeading = true;
    const role = classifyHeading(heading.normalizedKey);

    if (topic !== null && heading.level > topic.level && role.kind === "generic") {
      topic.lines.push(...section.lines);
      continue;
    }
    flushTopic();
    if (bucket !== null && heading.level <= bucket.level) bucket = null;

    if (isTitle) {
      const body = readSectionBody(section.lines);
      if (body.prose.length > 0) summary ??= body.prose;
      continue;
    }
    switch (role.kind) {
      case "verdict":
        continue;
      case "summary": {
        const body = readSectionBody(section.lines);
        const text = body.prose || body.listItems.join(" · ");
        if (text.length > 0) summary = text;
        continue;
      }
      case "bucket": {
        bucket = {
          severity: role.severity,
          level: heading.level,
          headingKey: heading.normalizedKey,
        };
        const targetBucket = role.severity !== null ? bucketKeyFor(role.severity) : null;
        const body = readSectionBody(section.lines);
        const hasChildSubheading =
          nextSection !== undefined &&
          nextSection.heading !== null &&
          nextSection.heading.level > heading.level;
        const rawEntries =
          body.rawListItems.length > 0 ? body.rawListItems : body.rawProseParagraphs;
        let clearanceText: string | null = null;
        let pushedBucketItem = false;
        for (const rawItem of rawEntries) {
          const lead = readBulletLead(rawItem);
          if (lead.rest.length === 0) continue;
          if (isClearanceClause(lead.rest)) {
            if (lead.topic !== null) {
              items.push({
                topicLabel: lead.topic,
                severity: "pass",
                headline: clip(firstSentence(lead.rest), LABEL_MAX_CHARS),
                detail:
                  lead.rest.length > LABEL_MAX_CHARS ? clip(lead.rest, ITEM_MAX_CHARS * 2) : null,
                codeSnippet: null,
                sourceHeadingKey: heading.normalizedKey || null,
              });
            } else {
              clearanceText ??= lead.rest;
            }
            continue;
          }
          if (body.rawListItems.length === 0 && hasChildSubheading && lead.rest.endsWith(":")) {
            continue;
          }
          const severity =
            lead.severity ??
            (role.severity === "blocker" && hasNegatedBlockClause(lead.rest)
              ? inferCouncilSeverity(lead.rest)
              : (role.severity ?? inferCouncilSeverity(lead.rest)));
          items.push({
            topicLabel: lead.topic,
            severity,
            headline: clip(firstSentence(lead.rest), LABEL_MAX_CHARS),
            detail: lead.rest.length > LABEL_MAX_CHARS ? clip(lead.rest, ITEM_MAX_CHARS * 2) : null,
            codeSnippet: null,
            sourceHeadingKey: heading.normalizedKey || null,
          });
          pushedBucketItem = true;
        }
        if (
          clearanceText !== null &&
          !pushedBucketItem &&
          targetBucket !== null &&
          !bucketClearances.has(targetBucket)
        ) {
          if (isNonePlaceholder(clearanceText)) {
            bucketClearances.set(targetBucket, {
              label: "None found",
              excerpt: "",
              sourceHeadingKey: heading.normalizedKey || null,
            });
          } else {
            const label = clip(firstSentence(clearanceText), LABEL_MAX_CHARS);
            bucketClearances.set(targetBucket, {
              label,
              excerpt:
                clearanceText.length > LABEL_MAX_CHARS
                  ? clip(clearanceText, EXCERPT_MAX_CHARS)
                  : label,
              sourceHeadingKey: heading.normalizedKey || null,
            });
          }
        }
        if (body.codeSnippet !== null && items.length > 0) {
          const last = items[items.length - 1]!;
          if (last.codeSnippet === null) {
            items[items.length - 1] = { ...last, codeSnippet: body.codeSnippet };
          }
        }
        continue;
      }
      case "generic":
      case "topic":
        topic = {
          label: heading.text,
          headingKey: heading.normalizedKey,
          level: heading.level,
          lines: [...section.lines],
        };
        continue;
    }
  }
  flushTopic();
  return { items, bucketClearances, summary };
}

function readStructuredItems(result: WireDelegatedStructuredResult | null): {
  readonly items: ReadonlyArray<SeatItem>;
  readonly bucketClearances: ReadonlyMap<BucketKey, BucketClearance>;
  readonly summary: string | null;
} | null {
  if (result?.status !== "accepted" || !isRecord(result.value)) return null;
  const value = result.value;
  const findings = Array.isArray(value.findings) ? value.findings : null;
  const sections = Array.isArray(value.sections) ? value.sections : null;
  if (findings === null && sections === null) return null;
  const items: SeatItem[] = [];

  for (const raw of findings ?? []) {
    if (!isRecord(raw)) continue;
    const severity = readSeverityValue(raw.priority) ?? readSeverityValue(raw.severity);
    const issue = readString(raw, ["issue", "title", "summary", "message"]);
    if (severity === null || issue === null) continue;
    const file = readString(raw, ["file", "path"]);
    const line =
      typeof raw.line === "number" && Number.isSafeInteger(raw.line) && raw.line > 0
        ? raw.line
        : null;
    const fix = readString(raw, ["fix", "suggestion", "recommendation"]);
    const source = file === null ? null : line === null ? file : `${file}:${line}`;
    const detail = [source, fix === null ? null : `Fix: ${fix}`].filter(Boolean).join(" · ");
    const anchor: ParsedFileAnchor | null =
      file === null
        ? null
        : {
            label: source!,
            file: (file.split("/").pop() ?? file).toLowerCase(),
            line,
          };
    items.push({
      topicLabel: readString(raw, ["topic", "category", "area", "section", "component"]) ?? file,
      fileAnchor: anchor,
      severity,
      headline: clipWordSafe(issue, LABEL_MAX_CHARS),
      detail: detail.length > 0 ? clipWordSafe(`${issue} · ${detail}`, EXCERPT_MAX_CHARS) : null,
      codeSnippet: readString(raw, ["snippet", "codeSnippet", "code"]),
      sourceHeadingKey: null,
    });
  }

  for (const raw of sections ?? []) {
    if (!isRecord(raw)) continue;
    const label = readString(raw, ["title", "heading", "topic", "name"]);
    const body = readString(raw, ["body", "summary", "content", "text"]);
    if (label === null || body === null) continue;
    const severity =
      readSeverityValue(raw.severity) ??
      readSeverityValue(raw.priority) ??
      readSeverityValue(raw.verdict) ??
      inferCouncilSeverity(`${label} ${body}`);
    items.push({
      topicLabel: label,
      severity,
      headline: clip(firstSentence(stripInline(body)), LABEL_MAX_CHARS),
      detail: clip(stripInline(body), EXCERPT_MAX_CHARS),
      codeSnippet: readString(raw, ["snippet", "codeSnippet", "code"]),
      sourceHeadingKey: null,
    });
  }

  const summary = typeof value.summary === "string" ? nonEmptyString(value.summary) : null;
  return { items, bucketClearances: new Map(), summary };
}

function formatModelLabel(agent: FleetAgentEntry): string | null {
  const parts = [agent.model, agent.effort].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}

function analyzeSeat(input: CouncilMatrixInput): SeatAnalysis {
  const { agent, reportMarkdown, structuredResult } = input;
  const review = readCouncilReview(agent.structuredVerdict, structuredResult ?? undefined);
  const markdown = nonEmptyString(reportMarkdown);
  const verdict = review?.verdict ?? parseCouncilVerdict(markdown);
  const providerMeta = resolveProviderIdentityMeta(agent.providerDriver, agent.providerInstanceId);
  const attentionLabel =
    input.statusCode === "PAUSED" || agent.isPaused
      ? "Paused"
      : input.statusCode === "NEEDS_INPUT"
        ? "Needs input"
        : input.statusCode === "NEEDS_SECRET"
          ? "Needs secret"
          : null;
  const needsApproval =
    attentionLabel === null &&
    (input.statusCode === "NEEDS_APPROVAL" ||
      agent.operatorPendingActions.some((action) => action.kind === "approval") ||
      agent.phase === "awaiting_approval");
  const otherAttention = needsApproval
    ? null
    : (attentionLabel ??
      (input.needsOperatorAttention ||
      agent.operatorPendingActionCount > 0 ||
      agent.operatorPendingActions.length > 0
        ? "Needs You"
        : null));
  const isPending =
    agent.isActive || input.isLoading === true || needsApproval || otherAttention !== null;
  const structured = readStructuredItems(structuredResult);
  const parsed =
    structured !== null && structured.items.length > 0
      ? structured
      : markdown !== null
        ? readMarkdownItems(markdown)
        : null;
  const hasReport =
    !isPending && (markdown !== null || review !== undefined || structured !== null);
  const exceptionKind: CouncilSeatExceptionKind = needsApproval
    ? "approval"
    : otherAttention !== null
      ? "attention"
      : agent.isFailed
        ? "failed"
        : !isPending && (verdict.kind === "block" || verdict.blockersCount > 0)
          ? "blocking"
          : "none";
  const reportState: CouncilSeatReportState = agent.isFailed
    ? "failed"
    : isPending
      ? "pending"
      : hasReport
        ? "ready"
        : "missing";
  const seat: CouncilMatrixSeat = {
    key: agent.key,
    subagentId: agent.subagentId,
    waveId: agent.waveId,
    seatIndex: resolveRecordedSeatIndex(agent),
    title: agent.title,
    providerKey: resolveProviderIdentityKey(agent.providerDriver, agent.providerInstanceId),
    providerColorVar: providerMeta.colorVar,
    modelLabel: formatModelLabel(agent),
    verdict,
    tokenCount: resolveTotalTokens(agent.tokenUsage),
    exceptionKind,
    attentionLabel: otherAttention,
    reportState,
    hasSubstantiveFinding: exceptionKind !== "none" || reportState !== "ready",
  };
  const isReady = reportState === "ready";
  const summary = review?.summary ?? structured?.summary ?? parsed?.summary ?? null;
  return {
    seat,
    agent,
    isPending,
    hasReport,
    items: isReady ? (parsed?.items ?? []) : [],
    bucketClearances: isReady ? (parsed?.bucketClearances ?? new Map()) : new Map(),
    summary,
  };
}

function stemWord(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

// findMatchingHeadingKey also accepts a shared first word; demand real overlap before merging rows.
function isConfidentAlignment(left: string, right: string): boolean {
  if (left === right || left.startsWith(right) || right.startsWith(left)) return true;
  const leftStems = left.split(" ").map(stemWord);
  const rightStems = new Set(right.split(" ").map(stemWord));
  const shared = leftStems.filter((stem) => rightStems.has(stem)).length;
  if (shared >= Math.min(2, leftStems.length, rightStems.size)) return true;
  const overlap = tokenSetOverlap(tokenizeDeltaText(left), tokenizeDeltaText(right));
  return overlap.jaccard >= 0.5 || (overlap.intersection >= 2 && overlap.overlapCoeff >= 0.5);
}

interface RowAccumulator {
  readonly key: string;
  readonly label: string;
  sectionLabel: string | null;
  fileAnchor: ParsedFileAnchor | null;
  readonly tokens: ReadonlySet<string>;
  readonly order: number;
  readonly itemsBySeat: Map<string, SeatItem[]>;
}

const FILE_LINE_PROXIMITY_THRESHOLD = 25;

function anchorsMatchConservatively(
  left: ParsedFileAnchor | null | undefined,
  right: ParsedFileAnchor | null | undefined,
  leftTokens: ReadonlySet<string>,
  rightTokens: ReadonlySet<string>,
): boolean {
  if (!left || !right || left.file !== right.file) return false;
  if (
    left.line !== null &&
    right.line !== null &&
    Math.abs(left.line - right.line) <= FILE_LINE_PROXIMITY_THRESHOLD
  ) {
    return true;
  }
  return tokenSetOverlap(leftTokens, rightTokens).intersection >= 1;
}

class TopicAligner {
  readonly anchors: MarkdownHeadingAnchor[] = [];
  readonly rows = new Map<string, RowAccumulator>();

  add(seatKey: string, label: string, item: SeatItem): void {
    const cleanLabel = stripOrdinalPrefix(label) || label;
    const itemTokens = tokenizeDeltaText(`${cleanLabel} ${item.headline}`);
    const key = this.resolveKey(seatKey, cleanLabel, item.fileAnchor ?? null, itemTokens);
    const row = this.rows.get(key)!;
    if (
      row.sectionLabel === null &&
      item.sectionLabel &&
      item.sectionLabel.toLowerCase() !== row.label.toLowerCase()
    ) {
      row.sectionLabel = item.sectionLabel;
    }
    if (row.fileAnchor === null && item.fileAnchor) {
      row.fileAnchor = item.fileAnchor;
    } else if (
      row.fileAnchor !== null &&
      row.fileAnchor.line === null &&
      item.fileAnchor?.line !== null &&
      item.fileAnchor?.file === row.fileAnchor.file
    ) {
      row.fileAnchor = item.fileAnchor;
    }
    const existing = row.itemsBySeat.get(seatKey);
    if (existing) existing.push(item);
    else row.itemsBySeat.set(seatKey, [item]);
  }

  private resolveKey(
    seatKey: string,
    label: string,
    fileAnchor: ParsedFileAnchor | null,
    itemTokens: ReadonlySet<string>,
  ): string {
    if (isPathLike(label)) {
      const key = `file:${label.toLowerCase()}`;
      this.ensureRow(key, label, fileAnchor, itemTokens);
      return key;
    }
    const parsed = extractMarkdownHeadings(`## ${label}`)[0];
    if (parsed === undefined || parsed.normalizedKey.length === 0) {
      const key = `topic:${label.toLowerCase()}`;
      this.ensureRow(key, label, fileAnchor, itemTokens);
      return key;
    }
    for (const anchor of this.anchors) {
      const matched = findMatchingHeadingKey([anchor], parsed.normalizedKey);
      if (matched !== null && isConfidentAlignment(matched, parsed.normalizedKey)) return matched;
    }
    // Cross-seat clustering: prefer file:line anchor overlap, then conservative token overlap.
    const labelTokens = tokenizeDeltaText(parsed.normalizedKey);
    let bestKey: string | null = null;
    let bestScore = 0;
    for (const row of this.rows.values()) {
      if (row.itemsBySeat.has(seatKey)) continue;
      if (anchorsMatchConservatively(fileAnchor, row.fileAnchor, itemTokens, row.tokens)) {
        return row.key;
      }
      const titleScore = findingMatchScore(labelTokens, row.tokens);
      if (titleScore >= 0.5 && titleScore > bestScore) {
        bestScore = titleScore;
        bestKey = row.key;
      }
    }
    if (bestKey !== null) return bestKey;

    const displayLabel = stripOrdinalPrefix(parsed.text);
    this.anchors.push(parsed);
    this.ensureRow(parsed.normalizedKey, displayLabel, fileAnchor, labelTokens);
    return parsed.normalizedKey;
  }

  private ensureRow(
    key: string,
    label: string,
    fileAnchor: ParsedFileAnchor | null,
    tokens: ReadonlySet<string>,
  ): void {
    if (!this.rows.has(key)) {
      this.rows.set(key, {
        key,
        label,
        sectionLabel: null,
        fileAnchor,
        tokens,
        order: this.rows.size,
        itemsBySeat: new Map(),
      });
    }
  }
}

const BUCKET_ROWS = [
  { key: "bucket:blockers", label: "Blockers", severities: ["blocker"] },
  { key: "bucket:majors", label: "Major Findings", severities: ["major"] },
  { key: "bucket:minor-risks", label: "Minor & Risks", severities: ["risk", "minor", "note"] },
  { key: "bucket:summary", label: "Summary", severities: ["pass"] },
] as const satisfies ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly severities: ReadonlyArray<CouncilCellSeverity>;
}>;

type BucketKey = (typeof BUCKET_ROWS)[number]["key"];

function bucketKeyFor(severity: CouncilCellSeverity): BucketKey {
  return (
    BUCKET_ROWS.find((row) => (row.severities as ReadonlyArray<string>).includes(severity))?.key ??
    "bucket:minor-risks"
  );
}

function verdictSeverity(verdict: CouncilVerdictSummary): CouncilCellSeverity {
  switch (verdict.kind) {
    case "block":
      return "blocker";
    case "changes":
      return "major";
    case "warning":
      return "risk";
    case "approve":
      return "pass";
    case "neutral":
      return "note";
  }
}

function strongestItem(items: ReadonlyArray<SeatItem>): SeatItem {
  return items.reduce((best, item) =>
    councilSeverityRank(item.severity) < councilSeverityRank(best.severity) ? item : best,
  );
}

function buildCellFromItems(
  seatKey: string,
  rowKey: string,
  items: ReadonlyArray<SeatItem>,
  prefixTopic: boolean,
): CouncilMatrixCell {
  const ordered = items.toSorted(
    (left, right) => councilSeverityRank(left.severity) - councilSeverityRank(right.severity),
  );
  const top = strongestItem(ordered);
  const describe = (item: SeatItem) =>
    prefixTopic && item.topicLabel !== null
      ? `${item.topicLabel}: ${item.headline}`
      : item.headline;
  const excerpt =
    ordered.length === 1
      ? (top.detail ?? describe(top))
      : [
          ...ordered
            .slice(0, MAX_ITEMS_PER_CELL)
            .map((item) => `- ${clip(describe(item), ITEM_MAX_CHARS)}`),
          ...(ordered.length > MAX_ITEMS_PER_CELL
            ? [`+${ordered.length - MAX_ITEMS_PER_CELL} more`]
            : []),
        ].join("\n");
  return {
    seatKey,
    severity: top.severity,
    stance: stanceForSeverity(top.severity),
    label: clipWordSafe(describe(top), LABEL_MAX_CHARS),
    excerpt: clipWordSafe(excerpt, EXCERPT_MAX_CHARS),
    codeSnippet: ordered.find((item) => item.codeSnippet !== null)?.codeSnippet ?? null,
    findingId: `${seatKey}::${rowKey}`,
    sourceHeadingKey:
      top.sourceHeadingKey ??
      ordered.find((item) => item.sourceHeadingKey !== null)?.sourceHeadingKey ??
      null,
    findingLabels: ordered.map((item) => describe(item)),
  };
}

function buildEmptyCell(
  analysis: SeatAnalysis,
  rowKey: string,
  severity: CouncilCellSeverity,
  label: string,
  excerpt = "",
  sourceHeadingKey: string | null = null,
): CouncilMatrixCell {
  return {
    seatKey: analysis.seat.key,
    severity,
    stance: stanceForSeverity(severity),
    label,
    excerpt,
    codeSnippet: null,
    findingId: `${analysis.seat.key}::${rowKey}`,
    sourceHeadingKey,
  };
}

function unavailableLabel(analysis: SeatAnalysis): string | null {
  if (analysis.seat.reportState === "ready") return null;
  if (analysis.seat.exceptionKind === "approval") return "Needs approval";
  if (analysis.seat.attentionLabel) return analysis.seat.attentionLabel;
  if (analysis.seat.reportState === "failed") return "Seat failed";
  if (analysis.agent.isActive) return "Still running";
  if (analysis.isPending) return "Loading report";
  return "No report";
}

function finalizeRow(
  key: string,
  label: string,
  cells: ReadonlyArray<CouncilMatrixCell>,
  reportingSeatKeys: ReadonlySet<string>,
  provenance?: {
    readonly sectionLabel?: string | null | undefined;
    readonly fileAnchor?: string | null | undefined;
  },
): CouncilMatrixTopicRow & { readonly agreement: number; readonly coverage: number } {
  const cellsBySeatKey: Record<string, CouncilMatrixCell> = {};
  let highestSeverity: CouncilCellSeverity = "na";
  const tierCounts = new Map<number, number>();
  const raisedTierCounts = new Map<number, number>();
  let reporting = 0;
  let coverage = 0;
  let raisedCount = 0;
  let explicitPassCount = 0;
  let silentCount = 0;
  let raisedIssueCount = 0;
  const raisedCells: CouncilMatrixCell[] = [];
  for (const cell of cells) {
    cellsBySeatKey[cell.seatKey] = cell;
    if (councilSeverityRank(cell.severity) < councilSeverityRank(highestSeverity)) {
      highestSeverity = cell.severity;
    }
    if (!reportingSeatKeys.has(cell.seatKey)) continue;
    reporting += 1;
    // Silent/unraised cells never agree with "pass" or with any raised finding.
    if (cell.stance === "silent") {
      silentCount += 1;
      continue;
    }
    coverage += 1;
    if (cell.stance === "explicit_pass") {
      explicitPassCount += 1;
    } else {
      raisedCount += 1;
      raisedCells.push(cell);
      const rTier = SEVERITY_TIER[cell.severity];
      raisedTierCounts.set(rTier, (raisedTierCounts.get(rTier) ?? 0) + 1);
    }
    const tier = SEVERITY_TIER[cell.severity];
    if (tier > 0) raisedIssueCount += 1;
    tierCounts.set(tier, (tierCounts.get(tier) ?? 0) + 1);
  }
  const modal = tierCounts.size > 0 ? Math.max(...tierCounts.values()) : 0;
  const agreement = reporting < 2 ? 0 : modal / reporting;
  const hasDivergence =
    reporting >= 2 && (tierCounts.size > 1 || (raisedIssueCount > 0 && silentCount > 0));
  const hasSeveritySplit = raisedCount >= 2 && raisedTierCounts.size > 1;
  let uniqueEscalationSeatKey: string | null = null;
  if (raisedCount >= 2 && (highestSeverity === "blocker" || highestSeverity === "major")) {
    const highestTier = SEVERITY_TIER[highestSeverity];
    const escalators = raisedCells.filter((cell) => SEVERITY_TIER[cell.severity] === highestTier);
    const lowerRaisers = raisedCells.filter((cell) => SEVERITY_TIER[cell.severity] < highestTier);
    if (escalators.length === 1 && lowerRaisers.length > 0) {
      uniqueEscalationSeatKey = escalators[0]!.seatKey;
    }
  }
  const signalKind: CouncilSignalKind =
    raisedCount >= 2
      ? "converging"
      : raisedCount === 1 && isHighCriticalitySeverity(highestSeverity)
        ? "lone_high"
        : raisedCount === 0 && explicitPassCount > 0
          ? "clearance"
          : "lone_low";
  return {
    topicKey: key,
    topicLabel: label,
    sectionLabel: provenance?.sectionLabel ?? null,
    fileAnchor: provenance?.fileAnchor ?? null,
    hasDivergence,
    highestSeverity,
    raisedCount,
    explicitPassCount,
    silentCount,
    activeSeatCount: reporting,
    signalKind,
    isLoneHighCrit: signalKind === "lone_high",
    uniqueEscalationSeatKey,
    hasSeveritySplit,
    cellsBySeatKey,
    agreement,
    coverage,
  };
}

export function buildCouncilMatrix(
  inputs: ReadonlyArray<CouncilMatrixInput>,
  options?: BuildCouncilMatrixOptions,
): CouncilMatrixData {
  const analyses = inputs.map(analyzeSeat);
  const seats = analyses.map((analysis) => analysis.seat);
  const reporting = analyses.filter((analysis) => analysis.seat.reportState === "ready");
  const reportingSeatKeys = new Set(reporting.map((analysis) => analysis.seat.key));
  const unresolvedSeatCount = Math.max(0, Math.trunc(options?.unresolvedSeatCount ?? 0));

  const aligner = new TopicAligner();
  for (const analysis of reporting) {
    for (const item of analysis.items) {
      if (item.topicLabel !== null) aligner.add(analysis.seat.key, item.topicLabel, item);
    }
  }
  const topicRows = [...aligner.rows.values()];
  const anyShared = topicRows.some((row) => row.itemsBySeat.size >= 2);
  const bucketMode = topicRows.length === 0 || (reporting.length >= 2 && !anyShared);

  type FinalRow = ReturnType<typeof finalizeRow>;
  const finalRows: FinalRow[] = [];

  if (!bucketMode) {
    const built = topicRows.map((row) => {
      const cells = analyses.map((analysis) => {
        const unavailable = unavailableLabel(analysis);
        if (unavailable !== null) return buildEmptyCell(analysis, row.key, "na", unavailable);
        const items = row.itemsBySeat.get(analysis.seat.key);
        return items
          ? buildCellFromItems(analysis.seat.key, row.key, items, false)
          : buildEmptyCell(analysis, row.key, "na", "Not raised");
      });
      return {
        row,
        final: finalizeRow(row.key, row.label, cells, reportingSeatKeys, {
          sectionLabel: row.sectionLabel,
          fileAnchor: row.fileAnchor?.label ?? null,
        }),
      };
    });
    built.sort(
      (left, right) =>
        councilSeverityRank(left.final.highestSeverity) -
          councilSeverityRank(right.final.highestSeverity) ||
        Number(right.final.hasDivergence) - Number(left.final.hasDivergence) ||
        right.final.coverage - left.final.coverage ||
        left.row.order - right.row.order,
    );
    finalRows.push(...built.map(({ final }) => final));
  }

  const bucketItems = new Map<string, Map<BucketKey, SeatItem[]>>();
  for (const analysis of reporting) {
    const byBucket = new Map<BucketKey, SeatItem[]>();
    for (const item of analysis.items) {
      if (!bucketMode && item.topicLabel !== null) continue;
      const key = bucketKeyFor(item.severity);
      const list = byBucket.get(key);
      if (list) list.push(item);
      else byBucket.set(key, [item]);
    }
    bucketItems.set(analysis.seat.key, byBucket);
  }

  for (const bucket of BUCKET_ROWS) {
    const isSummary = bucket.key === "bucket:summary";
    const hasContent = reporting.some(
      (analysis) => (bucketItems.get(analysis.seat.key)?.get(bucket.key)?.length ?? 0) > 0,
    );
    const include = bucketMode ? reporting.length > 0 : hasContent && !isSummary;
    if (!include) continue;
    const cells = analyses.map((analysis) => {
      const unavailable = unavailableLabel(analysis);
      if (unavailable !== null) return buildEmptyCell(analysis, bucket.key, "na", unavailable);
      const items = bucketItems.get(analysis.seat.key)?.get(bucket.key) ?? [];
      if (isSummary) {
        const severity = verdictSeverity(analysis.seat.verdict);
        const text = analysis.summary ?? items.map((item) => item.headline).join(" · ");
        return {
          seatKey: analysis.seat.key,
          severity,
          stance: stanceForSeverity(severity),
          label: analysis.seat.verdict.label,
          excerpt: clip(text, EXCERPT_MAX_CHARS),
          codeSnippet: null,
          findingId: `${analysis.seat.key}::${bucket.key}`,
        };
      }
      if (items.length > 0) {
        return buildCellFromItems(analysis.seat.key, bucket.key, items, true);
      }
      const clearance = bucketMode ? analysis.bucketClearances.get(bucket.key) : undefined;
      if (clearance !== undefined) {
        return buildEmptyCell(
          analysis,
          bucket.key,
          "pass",
          clearance.label,
          clearance.excerpt,
          clearance.sourceHeadingKey,
        );
      }
      return buildEmptyCell(analysis, bucket.key, "na", "Not raised");
    });
    finalRows.push(finalizeRow(bucket.key, bucket.label, cells, reportingSeatKeys));
  }

  const digestSeats = reporting.map((analysis) => ({
    entry: analysis.agent,
    verdict: analysis.seat.verdict,
    markdown: "",
  }));
  const judged = reporting.filter((analysis) => analysis.seat.verdict.kind !== "neutral");
  const scoredRows = finalRows.filter((row) => row.coverage > 0);
  let alignedPercent = 0;
  if (reporting.length >= 2) {
    if (scoredRows.length > 0) {
      const mean = scoredRows.reduce((sum, row) => sum + row.agreement, 0) / scoredRows.length;
      alignedPercent = Math.round(mean * 100);
    } else if (judged.length >= 2) {
      const counts = new Map<string, number>();
      for (const analysis of judged) {
        counts.set(analysis.seat.verdict.kind, (counts.get(analysis.seat.verdict.kind) ?? 0) + 1);
      }
      alignedPercent = Math.round((Math.max(...counts.values()) / reporting.length) * 100);
    }
  }

  const substantiveSeatKeys = new Set<string>();
  for (const row of finalRows) {
    if (row.topicKey === "bucket:summary") continue;
    for (const [seatKey, cell] of Object.entries(row.cellsBySeatKey)) {
      if (cell.stance !== "silent") substantiveSeatKeys.add(seatKey);
    }
  }
  const resolvedSeats: CouncilMatrixSeat[] = seats.map((seat) => ({
    ...seat,
    hasSubstantiveFinding: seat.hasSubstantiveFinding || substantiveSeatKeys.has(seat.key),
  }));
  const activeReadySeatCount =
    resolvedSeats.filter((seat) => seat.reportState === "ready" && seat.hasSubstantiveFinding)
      .length || reportingSeatKeys.size;

  const rows: CouncilMatrixTopicRow[] = finalRows.map(
    ({
      topicKey,
      topicLabel,
      sectionLabel,
      fileAnchor,
      hasDivergence,
      highestSeverity,
      raisedCount,
      explicitPassCount,
      silentCount,
      signalKind,
      isLoneHighCrit,
      uniqueEscalationSeatKey,
      hasSeveritySplit,
      cellsBySeatKey,
    }) => ({
      topicKey,
      topicLabel,
      sectionLabel,
      fileAnchor,
      hasDivergence,
      highestSeverity,
      raisedCount,
      explicitPassCount,
      silentCount,
      activeSeatCount: activeReadySeatCount,
      signalKind,
      isLoneHighCrit,
      uniqueEscalationSeatKey,
      hasSeveritySplit,
      cellsBySeatKey,
    }),
  );

  const clampedAlignedPercent = Math.min(100, Math.max(0, alignedPercent));
  const splitVerdict = hasSplitVerdicts(digestSeats);
  const blockerCount = rows.filter(
    (row) => row.topicKey !== "bucket:summary" && row.highestSeverity === "blocker",
  ).length;
  const divergenceCount = rows.filter((row) => row.hasDivergence).length;
  const roundSummary = buildCouncilRoundSummary({
    seats: resolvedSeats,
    rows,
    reportingSeatKeys,
    alignedPercent: clampedAlignedPercent,
    splitVerdict,
    blockerCount,
    divergenceCount,
    unresolvedSeatCount,
  });

  return {
    seats: resolvedSeats,
    rows,
    alignedPercent: clampedAlignedPercent,
    splitVerdict,
    blockerCount,
    divergenceCount,
    roundSummary,
  };
}

function buildCouncilRoundSummary(input: {
  readonly seats: ReadonlyArray<CouncilMatrixSeat>;
  readonly rows: ReadonlyArray<CouncilMatrixTopicRow>;
  readonly reportingSeatKeys: ReadonlySet<string>;
  readonly alignedPercent: number;
  readonly splitVerdict: boolean;
  readonly blockerCount: number;
  readonly divergenceCount: number;
  readonly unresolvedSeatCount: number;
}): CouncilRoundSummary {
  const {
    seats,
    rows,
    reportingSeatKeys,
    alignedPercent,
    splitVerdict,
    blockerCount,
    divergenceCount,
    unresolvedSeatCount,
  } = input;

  let approve = 0;
  let caution = 0;
  let changes = 0;
  let block = 0;
  let pending = 0;
  let failed = 0;
  let ready = 0;
  let missing = unresolvedSeatCount;

  for (const seat of seats) {
    if (seat.reportState === "pending") {
      pending += 1;
      continue;
    }
    if (seat.reportState === "failed") {
      failed += 1;
      continue;
    }
    if (seat.reportState === "missing") {
      missing += 1;
      continue;
    }
    ready += 1;
    switch (seat.verdict.kind) {
      case "approve":
        approve += 1;
        break;
      case "warning":
        caution += 1;
        break;
      case "changes":
        changes += 1;
        break;
      case "block":
        block += 1;
        break;
      case "neutral":
        break;
    }
  }

  const total = seats.length + unresolvedSeatCount;
  const counts: CouncilRoundCounts = {
    approve,
    caution,
    changes,
    block,
    pending,
    failed,
    ready,
    total,
  };

  const loneBlockerSet = new Set<string>();
  if (ready >= 2) {
    const blockingReadySeats = seats.filter(
      (seat) =>
        seat.reportState === "ready" &&
        (seat.verdict.kind === "block" ||
          seat.verdict.blockersCount > 0 ||
          seat.exceptionKind === "blocking"),
    );
    if (blockingReadySeats.length === 1) {
      loneBlockerSet.add(blockingReadySeats[0]!.key);
    }
    for (const row of rows) {
      if (row.topicKey === "bucket:summary") continue;
      const rowBlockers = seats.filter((seat) => {
        if (seat.reportState !== "ready" || !reportingSeatKeys.has(seat.key)) return false;
        const cell = row.cellsBySeatKey[seat.key];
        return cell?.severity === "blocker" && cell.stance === "raised";
      });
      if (rowBlockers.length === 1) {
        loneBlockerSet.add(rowBlockers[0]!.key);
      }
    }
  }
  const loneBlockerSeatKeys = seats
    .filter((seat) => loneBlockerSet.has(seat.key))
    .map((seat) => seat.key);

  let outcome: CouncilRoundOutcome;
  if (block > 0 || blockerCount > 0) {
    outcome = "hold";
  } else if (total === 0 || pending > 0 || (ready === 0 && failed === 0)) {
    outcome = "pending";
  } else if (ready === 0 && failed > 0) {
    outcome = "hold";
  } else if (changes > 0) {
    outcome = "changes";
  } else if (caution > 0) {
    outcome = "caution";
  } else if (approve > 0 && failed === 0 && missing === 0 && divergenceCount === 0) {
    outcome = "approve";
  } else {
    outcome = "mixed";
  }

  const judgedReady = approve + caution + changes + block;
  const maxVerdictCount = Math.max(approve, caution, changes, block);
  const allComplete =
    total >= 2 && ready === total && pending === 0 && failed === 0 && missing === 0;

  let consensusState: CouncilConsensusState;
  if (pending > 0) {
    consensusState = "pending";
  } else if (judgedReady < 2) {
    consensusState = "insufficient";
  } else if (loneBlockerSeatKeys.length > 0 && block <= 1) {
    consensusState = "lone_blocker";
  } else if (
    allComplete &&
    judgedReady === total &&
    maxVerdictCount === total &&
    divergenceCount === 0 &&
    alignedPercent === 100
  ) {
    consensusState = "full_consensus";
  } else if (splitVerdict || maxVerdictCount <= judgedReady / 2) {
    consensusState = "split";
  } else {
    consensusState = "majority";
  }

  return {
    outcome,
    consensusState,
    counts,
    loneBlockerSeatKeys,
  };
}

export function resolveDefaultCouncilFocus(matrix: CouncilMatrixData): {
  readonly topicKey: string | null;
  readonly seatKey: string | null;
} {
  if (matrix.rows.length === 0) {
    const fallbackSeat =
      matrix.seats.find((seat) => seat.exceptionKind === "blocking") ??
      matrix.seats.find((seat) => seat.exceptionKind !== "none") ??
      matrix.seats[0] ??
      null;
    return { topicKey: null, seatKey: fallbackSeat?.key ?? null };
  }

  const readySeatKeys = new Set(
    matrix.seats.filter((seat) => seat.reportState === "ready").map((seat) => seat.key),
  );
  const loneBlockerSet = new Set(matrix.roundSummary.loneBlockerSeatKeys);

  const rowPriority = (row: CouncilMatrixTopicRow): number => {
    if (row.highestSeverity === "blocker") return 0;
    if (row.highestSeverity === "major" || row.highestSeverity === "risk") return 1;
    if (row.hasDivergence && (row.highestSeverity === "minor" || row.highestSeverity === "note")) {
      return 2;
    }
    return 3;
  };

  const rowStats = matrix.rows.map((row, index) => {
    let blockerSeats = 0;
    let highImpactSeats = 0;
    let hasLoneBlocker = false;
    for (const seat of matrix.seats) {
      const cell = row.cellsBySeatKey[seat.key];
      if (!cell || cell.stance !== "raised") continue;
      if (cell.severity === "blocker") {
        blockerSeats += 1;
        if (loneBlockerSet.has(seat.key)) hasLoneBlocker = true;
      }
      if (cell.severity === "blocker" || cell.severity === "major" || cell.severity === "risk") {
        highImpactSeats += 1;
      }
    }
    const isLoneBlockerRow =
      row.topicKey !== "bucket:summary" &&
      readySeatKeys.size >= 2 &&
      blockerSeats === 1 &&
      hasLoneBlocker;
    return {
      row,
      index,
      priority: rowPriority(row),
      isSummary: row.topicKey === "bucket:summary" ? 1 : 0,
      isLoneBlockerRow: isLoneBlockerRow ? 1 : 0,
      blockerSeats,
      highImpactSeats,
    };
  });

  rowStats.sort(
    (left, right) =>
      left.priority - right.priority ||
      left.isSummary - right.isSummary ||
      right.isLoneBlockerRow - left.isLoneBlockerRow ||
      right.blockerSeats - left.blockerSeats ||
      councilSeverityRank(left.row.highestSeverity) -
        councilSeverityRank(right.row.highestSeverity) ||
      Number(right.row.hasDivergence) - Number(left.row.hasDivergence) ||
      right.highImpactSeats - left.highImpactSeats ||
      left.index - right.index,
  );

  const bestRow = rowStats[0]!.row;
  let bestSeatKey: string | null = null;

  if (bestRow.highestSeverity === "blocker") {
    const loneSeat = matrix.seats.find((seat) => {
      if (!loneBlockerSet.has(seat.key)) return false;
      const cell = bestRow.cellsBySeatKey[seat.key];
      return cell?.severity === "blocker" && cell.stance === "raised";
    });
    if (loneSeat) bestSeatKey = loneSeat.key;
  }

  if (bestSeatKey === null) {
    let bestRank = Number.POSITIVE_INFINITY;
    for (const seat of matrix.seats) {
      const cell = bestRow.cellsBySeatKey[seat.key];
      if (!cell || cell.stance === "silent") continue;
      const rank = councilSeverityRank(cell.severity);
      if (rank < bestRank) {
        bestRank = rank;
        bestSeatKey = seat.key;
      }
    }
  }

  return {
    topicKey: bestRow.topicKey,
    seatKey: bestSeatKey ?? matrix.seats[0]?.key ?? null,
  };
}

const DELTA_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "in",
  "on",
  "for",
  "to",
  "and",
  "or",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "with",
  "when",
  "while",
  "that",
  "this",
  "these",
  "those",
  "by",
  "at",
  "from",
  "as",
  "it",
  "its",
  "still",
  "can",
  "may",
  "does",
  "do",
  "into",
  "under",
  "during",
  "after",
  "before",
]);

function isRaisedIssueSeverity(severity: CouncilCellSeverity): boolean {
  return (
    severity === "blocker" || severity === "major" || severity === "risk" || severity === "minor"
  );
}

function normalizeDeltaKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, " ");
}

function tokenizeDeltaText(text: string): ReadonlySet<string> {
  const rawTokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0)
    .map(stemWord);
  const filtered = rawTokens.filter((token) => !DELTA_STOP_WORDS.has(token));
  return new Set(filtered.length > 0 ? filtered : rawTokens);
}

function tokenSetOverlap(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): { readonly intersection: number; readonly jaccard: number; readonly overlapCoeff: number } {
  if (left.size === 0 || right.size === 0) {
    return { intersection: 0, jaccard: 0, overlapCoeff: 0 };
  }
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  const minSize = Math.min(left.size, right.size);
  return {
    intersection,
    jaccard: union === 0 ? 0 : intersection / union,
    overlapCoeff: minSize === 0 ? 0 : intersection / minSize,
  };
}

function findingMatchScore(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  const { intersection, jaccard, overlapCoeff } = tokenSetOverlap(left, right);
  if (jaccard >= 0.4 || (intersection >= 2 && overlapCoeff >= 0.5)) {
    return Math.max(jaccard, overlapCoeff);
  }
  return 0;
}

interface DeltaFindingItem {
  readonly rowKey: string;
  readonly displayLabel: string;
  readonly severity: CouncilCellSeverity;
  readonly isBucket: boolean;
  readonly normalizedKey: string;
  readonly topicTokens: ReadonlySet<string>;
  readonly contentTokens: ReadonlySet<string>;
}

function extractDeltaFindings(matrix: CouncilMatrixData): ReadonlyArray<DeltaFindingItem> {
  const readySeatKeys = new Set(
    matrix.seats.filter((seat) => seat.reportState === "ready").map((seat) => seat.key),
  );
  const findings: DeltaFindingItem[] = [];

  for (const row of matrix.rows) {
    if (row.topicKey === "bucket:summary" || !isRaisedIssueSeverity(row.highestSeverity)) continue;
    const isBucket = row.topicKey.startsWith("bucket:");

    if (!isBucket) {
      const raisedLabels: string[] = [];
      for (const seat of matrix.seats) {
        if (!readySeatKeys.has(seat.key)) continue;
        const cell = row.cellsBySeatKey[seat.key];
        if (!cell || cell.stance !== "raised" || !isRaisedIssueSeverity(cell.severity)) continue;
        raisedLabels.push(...(cell.findingLabels ?? [cell.label]));
      }
      const source = row.topicKey.replace(/^(?:file:|topic:)/u, "");
      findings.push({
        rowKey: row.topicKey,
        displayLabel: row.topicLabel,
        severity: row.highestSeverity,
        isBucket: false,
        normalizedKey: normalizeDeltaKey(row.topicKey),
        topicTokens: tokenizeDeltaText(`${source} ${row.topicLabel}`),
        contentTokens: tokenizeDeltaText(`${row.topicLabel} ${raisedLabels.join(" ")}`),
      });
      continue;
    }

    // For coarse severity buckets, extract and deduplicate individual finding items across seats.
    const bucketEntries: Array<{
      label: string;
      severity: CouncilCellSeverity;
      tokens: ReadonlySet<string>;
      normalizedLabel: string;
    }> = [];
    for (const seat of matrix.seats) {
      if (!readySeatKeys.has(seat.key)) continue;
      const cell = row.cellsBySeatKey[seat.key];
      if (!cell || cell.stance !== "raised" || !isRaisedIssueSeverity(cell.severity)) continue;
      const labels =
        cell.findingLabels && cell.findingLabels.length > 0 ? cell.findingLabels : [cell.label];
      for (const rawLabel of labels) {
        const label = rawLabel.trim();
        if (label.length === 0) continue;
        const normalizedLabel = normalizeDeltaKey(label);
        const tokens = tokenizeDeltaText(label);
        const existing = bucketEntries.find(
          (entry) =>
            entry.normalizedLabel === normalizedLabel ||
            findingMatchScore(entry.tokens, tokens) > 0,
        );
        if (existing) {
          if (councilSeverityRank(cell.severity) < councilSeverityRank(existing.severity)) {
            existing.severity = cell.severity;
          }
        } else {
          bucketEntries.push({
            label,
            severity: cell.severity,
            tokens,
            normalizedLabel,
          });
        }
      }
    }

    for (const entry of bucketEntries) {
      findings.push({
        rowKey: row.topicKey,
        displayLabel: entry.label,
        severity: entry.severity,
        isBucket: true,
        normalizedKey: entry.normalizedLabel,
        topicTokens: entry.tokens,
        contentTokens: entry.tokens,
      });
    }
  }

  return findings;
}

export function computeCouncilRoundDelta(
  previous: CouncilMatrixData | null,
  current: CouncilMatrixData,
): CouncilRoundDelta | null {
  if (previous === null) return null;

  const prevFindings = extractDeltaFindings(previous);
  const currFindings = extractDeltaFindings(current);

  const matchedPrev = new Set<number>();
  const matchedCurr = new Set<number>();
  const prevExactTopic = new Map<string, number[]>();
  const prevExactBucketLabel = new Map<string, number[]>();

  prevFindings.forEach((item, index) => {
    const map = item.isBucket ? prevExactBucketLabel : prevExactTopic;
    const list = map.get(item.normalizedKey);
    if (list) list.push(index);
    else map.set(item.normalizedKey, [index]);
  });

  // 1. Exact normalized key matches: topicKey for non-bucket rows, exact finding label for buckets.
  currFindings.forEach((currItem, currIndex) => {
    const map = currItem.isBucket ? prevExactBucketLabel : prevExactTopic;
    const candidates = map.get(currItem.normalizedKey);
    if (!candidates) return;
    const prevIndex = candidates.find((candidate) => !matchedPrev.has(candidate));
    if (prevIndex !== undefined) {
      matchedPrev.add(prevIndex);
      matchedCurr.add(currIndex);
    }
  });

  // 2. Token similarity for remaining findings (topic Jaccard for topic<->topic, content similarity for buckets).
  const overlapCandidates: Array<{
    readonly prevIndex: number;
    readonly currIndex: number;
    readonly score: number;
  }> = [];

  currFindings.forEach((currItem, currIndex) => {
    if (matchedCurr.has(currIndex)) return;
    prevFindings.forEach((prevItem, prevIndex) => {
      if (matchedPrev.has(prevIndex)) return;
      let score = 0;
      if (!currItem.isBucket && !prevItem.isBucket) {
        const { jaccard } = tokenSetOverlap(currItem.topicTokens, prevItem.topicTokens);
        if (jaccard >= 0.5) score = jaccard;
      } else {
        score = findingMatchScore(currItem.contentTokens, prevItem.contentTokens);
      }
      if (score > 0) {
        overlapCandidates.push({ prevIndex, currIndex, score });
      }
    });
  });

  overlapCandidates.sort(
    (left, right) =>
      right.score - left.score ||
      left.currIndex - right.currIndex ||
      left.prevIndex - right.prevIndex,
  );
  for (const candidate of overlapCandidates) {
    if (matchedPrev.has(candidate.prevIndex) || matchedCurr.has(candidate.currIndex)) continue;
    matchedPrev.add(candidate.prevIndex);
    matchedCurr.add(candidate.currIndex);
  }

  const statusByTopicKey: Record<string, "persistent" | "new"> = {};
  let persistent = 0;
  let newCount = 0;
  currFindings.forEach((currItem, currIndex) => {
    if (matchedCurr.has(currIndex)) {
      persistent += 1;
      statusByTopicKey[currItem.rowKey] ??= "persistent";
    } else {
      newCount += 1;
      statusByTopicKey[currItem.rowKey] = "new";
    }
  });

  const resolvedDeferred =
    current.roundSummary.counts.total === 0 ||
    current.roundSummary.counts.ready < current.roundSummary.counts.total ||
    current.seats.some((seat) => seat.reportState !== "ready");

  const resolvedTopics = resolvedDeferred
    ? []
    : prevFindings
        .filter((_, prevIndex) => !matchedPrev.has(prevIndex))
        .map((prevItem) => ({
          topicKey: prevItem.rowKey,
          topicLabel: prevItem.displayLabel,
          previousSeverity: prevItem.severity,
        }));

  return {
    statusByTopicKey,
    resolvedTopics,
    resolvedDeferred,
    counts: {
      resolved: resolvedTopics.length,
      persistent,
      newCount,
    },
  };
}

/** Ordered blocking verdict targets across the entire wave (even past capped strip/graph limits). */
export function selectCouncilBlockerTargets(
  matrix: CouncilMatrixData,
): ReadonlyArray<CouncilBlockerTarget> {
  const targets: CouncilBlockerTarget[] = [];
  for (const seat of matrix.seats) {
    if (seat.exceptionKind !== "blocking") continue;
    let bestRow: CouncilMatrixTopicRow | null = null;
    let bestCell: CouncilMatrixCell | null = null;
    for (const row of matrix.rows) {
      const cell = row.cellsBySeatKey[seat.key];
      if (!cell || cell.severity === "na") continue;
      if (cell.severity === "blocker") {
        bestRow = row;
        bestCell = cell;
        break;
      }
      if (
        bestCell === null ||
        councilSeverityRank(cell.severity) < councilSeverityRank(bestCell.severity)
      ) {
        bestRow = row;
        bestCell = cell;
      }
    }
    const fallbackRow = bestRow ?? matrix.rows[0] ?? null;
    targets.push({
      seatKey: seat.key,
      subagentId: seat.subagentId,
      seatIndex: seat.seatIndex,
      seatTitle: seat.title,
      topicKey: fallbackRow?.topicKey ?? null,
      topicLabel: fallbackRow?.topicLabel ?? null,
      findingLabel: bestCell?.label ?? seat.verdict.label,
      blockersCount: Math.max(1, seat.verdict.blockersCount),
    });
  }
  return targets;
}

const EXCEPTION_RANK: Readonly<Record<CouncilSeatExceptionKind, number>> = {
  approval: 0,
  attention: 0,
  failed: 1,
  blocking: 2,
  none: 3,
};

/**
 * Ranks exceptions for inclusion inside capped views while keeping already-visible seats in place
 * and guaranteeing an explicitly jumped-to seat is revealed.
 */
export function selectCappedCouncilSeatKeys(
  seats: ReadonlyArray<CouncilMatrixSeat>,
  limit: number,
  focusedSeatKey: string | null,
  previouslyVisibleKeys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (limit <= 0) return [];
  if (seats.length <= limit) return seats.map((seat) => seat.key);
  const included = new Set<string>();
  const seatByKey = new Map(seats.map((seat) => [seat.key, seat]));

  // 1. Always include an explicitly focused seat.
  if (focusedSeatKey !== null && seatByKey.has(focusedSeatKey)) {
    included.add(focusedSeatKey);
  }
  // Prefer exceptions, but keep the row budget even when the entire wave needs attention.
  const exceptions = seats
    .filter((seat) => seat.exceptionKind !== "none")
    .toSorted(
      (left, right) => EXCEPTION_RANK[left.exceptionKind] - EXCEPTION_RANK[right.exceptionKind],
    );
  for (const seat of exceptions) {
    if (included.size >= limit) break;
    included.add(seat.key);
  }
  // 3. Preserve already-visible seats while reading so rows do not jump away mid-navigation.
  for (const key of previouslyVisibleKeys) {
    if (included.size >= limit) break;
    if (seatByKey.has(key)) included.add(key);
  }
  // 4. Fill remaining slots in stable seat order.
  for (const seat of seats) {
    if (included.size >= limit) break;
    included.add(seat.key);
  }

  // Emit in stable seat order (never renumber or shuffle existing visible seats).
  return seats.filter((seat) => included.has(seat.key)).map((seat) => seat.key);
}

/** Pip count for a severity pill: three for blockers, two for majors and risks, one for minors. */
export function councilSeverityPips(severity: CouncilCellSeverity): number {
  switch (severity) {
    case "blocker":
      return 3;
    case "major":
    case "risk":
      return 2;
    case "minor":
      return 1;
    default:
      return 0;
  }
}

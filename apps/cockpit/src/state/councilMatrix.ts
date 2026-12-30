import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";

import { getT, type Translator } from "../i18n/index.ts";
import {
  formatCouncilVerdictLabel,
  parseCouncilVerdict,
  readCouncilReview,
  type CouncilVerdictSummary,
} from "./councilCompareHelpers.ts";
import {
  clipWordSafe,
  councilBucketFor,
  fileAnchorsCompatible,
  firstSentence,
  inferCouncilSeverity,
  isPathLike,
  normalizeHeadingKey,
  parseCouncilReport,
  readSeverityValue,
  stripInlineMarkdown,
  stripOrdinalPrefix,
  toFileAnchor,
  type CouncilBucketClearance,
  type CouncilBucketKey,
  type CouncilCellSeverity,
  type CouncilReportItem,
  type ParsedFileAnchor,
} from "./councilReport.ts";
import { resolveRecordedSeatIndex } from "./councilSessionCache.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveProviderIdentityKey, resolveProviderIdentityMeta } from "./providerOptions.ts";
import { nonEmptyString, truncatePreview } from "./valueHelpers.ts";

export type { CouncilCellSeverity } from "./councilReport.ts";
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
/** `partial` seats sent only a preview or a bare verdict, so their silence says nothing. */
export type CouncilSeatReportState = "pending" | "missing" | "partial" | "ready" | "failed";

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
  readonly exceptionKind: CouncilSeatExceptionKind;
  readonly attentionLabel: "Needs input" | "Needs secret" | "Needs You" | "Paused" | null;
  readonly reportState: CouncilSeatReportState;
  /** The report is on its way, so the round is not settled yet even if the verdict is known. */
  readonly isLoadingReport: boolean;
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
  /** False when `reportMarkdown` is only the truncated result preview. */
  readonly hasFullReport?: boolean | undefined;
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
      case "Preview only":
        return t("Preview only");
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
const MAX_ITEMS_PER_CELL = 4;

/** What one seat contributed, read once per distinct report. */
interface SeatContent {
  readonly items: ReadonlyArray<CouncilReportItem>;
  readonly bucketClearances: ReadonlyMap<CouncilBucketKey, CouncilBucketClearance>;
  readonly summary: string | null;
}

interface SeatAnalysis {
  readonly seat: CouncilMatrixSeat;
  /** Why the seat cannot answer for a topic; null once its whole report was read. */
  readonly unavailable: string | null;
  readonly content: SeatContent | null;
  readonly summary: string | null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const trimmed = nonEmptyString(value);
      if (trimmed !== null) return trimmed;
    }
  }
  return null;
}

function clip(text: string, maxChars: number): string {
  return truncatePreview(text, maxChars) ?? "";
}

export function isHighCriticalitySeverity(severity: CouncilCellSeverity): boolean {
  return severity === "blocker" || severity === "major" || severity === "risk";
}

const structuredContents = new WeakMap<WireDelegatedStructuredResult, SeatContent>();

function readStructuredContent(result: WireDelegatedStructuredResult | null): SeatContent | null {
  if (result?.status !== "accepted" || !isRecord(result.value)) return null;
  const cached = structuredContents.get(result);
  if (cached !== undefined) return cached;
  const { findings, sections, summary } = result.value;
  if (!Array.isArray(findings) && !Array.isArray(sections)) return null;
  const items: CouncilReportItem[] = [];
  const push = (
    raw: Readonly<Record<string, unknown>>,
    item: Pick<
      CouncilReportItem,
      "topicLabel" | "fileAnchor" | "severity" | "headline" | "detail" | "text"
    >,
  ) =>
    items.push({
      ...item,
      sectionLabel: null,
      explicit: true,
      structured: false,
      codeSnippet: readString(raw, ["snippet", "codeSnippet", "code"]),
      sourceHeadingKey: null,
    });

  for (const raw of Array.isArray(findings) ? findings : []) {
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
    const source = file === null || line === null ? file : `${file}:${line}`;
    const detail = [source, fix === null ? null : `Fix: ${fix}`].filter(Boolean).join(" · ");
    push(raw, {
      topicLabel: readString(raw, ["topic", "category", "area", "section", "component"]) ?? file,
      fileAnchor: file === null ? null : { ...toFileAnchor(file, line), label: source! },
      severity,
      headline: clipWordSafe(issue, LABEL_MAX_CHARS),
      detail: detail.length > 0 ? clipWordSafe(`${issue} · ${detail}`, EXCERPT_MAX_CHARS) : null,
      text: issue,
    });
  }

  for (const raw of Array.isArray(sections) ? sections : []) {
    if (!isRecord(raw)) continue;
    const label = readString(raw, ["title", "heading", "topic", "name"]);
    const body = readString(raw, ["body", "summary", "content", "text"]);
    if (label === null || body === null) continue;
    const text = stripInlineMarkdown(body);
    push(raw, {
      topicLabel: label,
      fileAnchor: null,
      severity:
        readSeverityValue(raw.severity) ??
        readSeverityValue(raw.priority) ??
        readSeverityValue(raw.verdict) ??
        inferCouncilSeverity(`${label} ${body}`),
      headline: clip(firstSentence(text), LABEL_MAX_CHARS),
      detail: clip(text, EXCERPT_MAX_CHARS),
      text,
    });
  }

  const content: SeatContent = {
    items,
    bucketClearances: new Map(),
    summary: typeof summary === "string" ? nonEmptyString(summary) : null,
  };
  structuredContents.set(result, content);
  return content;
}

function analyzeSeat(input: CouncilMatrixInput): SeatAnalysis {
  const { agent, structuredResult } = input;
  const review = readCouncilReview(agent.structuredVerdict, structuredResult ?? undefined);
  const markdown = nonEmptyString(input.reportMarkdown);
  const structured = readStructuredContent(structuredResult);
  const hasStructuredEvidence = structured !== null && structured.items.length > 0;
  const isPartial =
    input.hasFullReport === false &&
    !hasStructuredEvidence &&
    (markdown !== null || review !== undefined || structured !== null);
  const stated = review?.verdict ?? parseCouncilVerdict(markdown);
  // A preview can prove a hold, but an approval read from one may hide the findings below it.
  const verdict =
    review === undefined &&
    input.hasFullReport === false &&
    stated.kind !== "block" &&
    stated.kind !== "changes"
      ? parseCouncilVerdict(null)
      : stated;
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
  // A typed verdict stands while its report loads; text read from a preview does not.
  const isLoadingReport = input.isLoading === true && !agent.isFailed;
  const isPending =
    agent.isActive ||
    needsApproval ||
    otherAttention !== null ||
    (isLoadingReport && review === undefined);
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
      : isPartial
        ? "partial"
        : markdown !== null || review !== undefined || structured !== null
          ? "ready"
          : "missing";
  const unavailable =
    reportState === "ready"
      ? null
      : needsApproval
        ? "Needs approval"
        : (otherAttention ??
          (reportState === "failed"
            ? "Seat failed"
            : agent.isActive
              ? "Still running"
              : isLoadingReport
                ? "Loading report"
                : isPartial
                  ? "Preview only"
                  : "No report"));
  const content =
    reportState !== "ready"
      ? null
      : structured !== null && structured.items.length > 0
        ? structured
        : markdown !== null
          ? parseCouncilReport(markdown)
          : null;
  return {
    seat: {
      key: agent.key,
      subagentId: agent.subagentId,
      waveId: agent.waveId,
      seatIndex: resolveRecordedSeatIndex(agent),
      title: agent.title,
      providerKey: resolveProviderIdentityKey(agent.providerDriver, agent.providerInstanceId),
      providerColorVar: resolveProviderIdentityMeta(agent.providerDriver, agent.providerInstanceId)
        .colorVar,
      modelLabel: [agent.model, agent.effort].filter(Boolean).join(" · ") || null,
      verdict,
      exceptionKind,
      attentionLabel: otherAttention,
      reportState,
      isLoadingReport,
      hasSubstantiveFinding: exceptionKind !== "none" || reportState !== "ready",
    },
    unavailable,
    content,
    summary: review?.summary ?? structured?.summary ?? content?.summary ?? null,
  };
}

function stemWord(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

interface TopicRow {
  readonly key: string;
  readonly label: string;
  sectionLabel: string | null;
  fileAnchor: ParsedFileAnchor | null;
  readonly tokens: ReadonlySet<string>;
  readonly itemsBySeat: Map<string, CouncilReportItem[]>;
}

const FILE_LINE_PROXIMITY_THRESHOLD = 25;

/**
 * Aligns findings across seats. Rows are indexed by file and by title token, so an item is only
 * compared with rows it shares evidence with instead of with every row in the round.
 */
class TopicAligner {
  readonly rows = new Map<string, TopicRow>();
  private readonly rowsByFile = new Map<string, Set<TopicRow>>();
  private readonly rowsByToken = new Map<string, TopicRow[]>();

  add(seatKey: string, rawLabel: string, item: CouncilReportItem): void {
    const label = stripOrdinalPrefix(rawLabel) || rawLabel;
    const row = this.resolveRow(seatKey, label, item);
    if (item.sectionLabel && item.sectionLabel.toLowerCase() !== row.label.toLowerCase()) {
      row.sectionLabel ??= item.sectionLabel;
    }
    const { fileAnchor } = item;
    if (
      fileAnchor !== null &&
      (row.fileAnchor === null ||
        (fileAnchorsCompatible(row.fileAnchor, fileAnchor) &&
          (row.fileAnchor.line === null ||
            (!(row.fileAnchor.path ?? "").includes("/") && (fileAnchor.path ?? "").includes("/")))))
    ) {
      row.fileAnchor = fileAnchor;
      const inFile = this.rowsByFile.get(fileAnchor.file);
      if (inFile) inFile.add(row);
      else this.rowsByFile.set(fileAnchor.file, new Set([row]));
    }
    const existing = row.itemsBySeat.get(seatKey);
    if (existing) existing.push(item);
    else row.itemsBySeat.set(seatKey, [item]);
  }

  private resolveRow(seatKey: string, label: string, item: CouncilReportItem): TopicRow {
    const itemTokens = tokenizeDeltaText(`${label} ${item.headline}`);
    const normalized = isPathLike(label) ? "" : normalizeHeadingKey(label);
    if (normalized.length === 0) {
      const key = `${isPathLike(label) ? "file" : "topic"}:${label.toLowerCase()}`;
      return this.rows.get(key) ?? this.createRow(key, label, itemTokens);
    }
    const labelTokens = tokenizeDeltaText(normalized);
    return (
      this.rows.get(normalized) ??
      this.findByTitle(seatKey, normalized, labelTokens, item.fileAnchor, true) ??
      this.findByFile(seatKey, item.fileAnchor, itemTokens) ??
      this.findByTitle(seatKey, normalized, labelTokens, item.fileAnchor, false) ??
      this.createRow(normalized, label, labelTokens)
    );
  }

  /** A seat's own findings stay apart: only an identical title merges them. */
  private findByTitle(
    seatKey: string,
    key: string,
    tokens: ReadonlySet<string>,
    anchor: ParsedFileAnchor | null,
    confidentOnly: boolean,
  ): TopicRow | null {
    const sharedByRow = new Map<TopicRow, number>();
    for (const token of tokens) {
      for (const row of this.rowsByToken.get(token) ?? []) {
        if (!row.itemsBySeat.has(seatKey)) sharedByRow.set(row, (sharedByRow.get(row) ?? 0) + 1);
      }
    }
    let best: TopicRow | null = null;
    let bestScore = 0;
    for (const [row, shared] of sharedByRow) {
      const jaccard = shared / (tokens.size + row.tokens.size - shared);
      const containment = shared / Math.min(tokens.size, row.tokens.size);
      const isElsewhere =
        anchor !== null &&
        row.fileAnchor !== null &&
        !fileAnchorsCompatible(anchor, row.fileAnchor);
      const matches = isElsewhere
        ? jaccard >= 0.6
        : jaccard >= 0.5 ||
          row.key.startsWith(`${key} `) ||
          key.startsWith(`${row.key} `) ||
          (!confidentOnly && shared >= 2 && containment >= 0.5);
      const score = Math.max(jaccard, confidentOnly ? 0 : containment);
      if (matches && score > bestScore) {
        best = row;
        bestScore = score;
      }
    }
    return best;
  }

  private findByFile(
    seatKey: string,
    anchor: ParsedFileAnchor | null,
    tokens: ReadonlySet<string>,
  ): TopicRow | null {
    if (anchor === null) return null;
    let best: TopicRow | null = null;
    let bestScore = 0;
    for (const row of this.rowsByFile.get(anchor.file) ?? []) {
      if (row.itemsBySeat.has(seatKey)) continue;
      if (row.fileAnchor !== null && !fileAnchorsCompatible(anchor, row.fileAnchor)) continue;
      const { intersection } = tokenSetOverlap(tokens, row.tokens);
      const distance =
        anchor.line === null || row.fileAnchor!.line === null
          ? null
          : Math.abs(anchor.line - row.fileAnchor!.line);
      const isNear = distance !== null && distance <= FILE_LINE_PROXIMITY_THRESHOLD;
      // Known lines far apart are usually different findings, so ask for more shared wording.
      if (!isNear && intersection < (distance === null ? 1 : 2)) continue;
      const score = intersection + (isNear ? 2 - distance / FILE_LINE_PROXIMITY_THRESHOLD : 0);
      if (score > bestScore) {
        best = row;
        bestScore = score;
      }
    }
    return best;
  }

  private createRow(key: string, label: string, tokens: ReadonlySet<string>): TopicRow {
    const row: TopicRow = {
      key,
      label,
      sectionLabel: null,
      fileAnchor: null,
      tokens,
      itemsBySeat: new Map(),
    };
    this.rows.set(key, row);
    for (const token of tokens) {
      const rows = this.rowsByToken.get(token);
      if (rows) rows.push(row);
      else this.rowsByToken.set(token, [row]);
    }
    return row;
  }
}

const BUCKET_ROWS: ReadonlyArray<{ readonly key: CouncilBucketKey; readonly label: string }> = [
  { key: "bucket:blockers", label: "Blockers" },
  { key: "bucket:majors", label: "Major Findings" },
  { key: "bucket:minor-risks", label: "Minor & Risks" },
  { key: "bucket:summary", label: "Summary" },
];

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

function buildCellFromItems(
  seatKey: string,
  rowKey: string,
  items: ReadonlyArray<CouncilReportItem>,
  prefixTopic: boolean,
): CouncilMatrixCell {
  const ordered = items.toSorted(
    (left, right) => councilSeverityRank(left.severity) - councilSeverityRank(right.severity),
  );
  const top = ordered[0]!;
  const describe = ({ topicLabel, headline }: CouncilReportItem) =>
    prefixTopic && topicLabel !== null && topicLabel !== headline
      ? `${topicLabel}: ${headline}`
      : headline;
  const listed = ordered
    .slice(0, MAX_ITEMS_PER_CELL)
    .map((item) => `- ${clip(describe(item), ITEM_MAX_CHARS)}`);
  if (ordered.length > MAX_ITEMS_PER_CELL) {
    listed.push(`+${ordered.length - MAX_ITEMS_PER_CELL} more`);
  }
  return {
    seatKey,
    severity: top.severity,
    stance: stanceForSeverity(top.severity),
    label: clipWordSafe(describe(top), LABEL_MAX_CHARS),
    excerpt:
      ordered.length === 1
        ? (top.detail ?? describe(top))
        : clipWordSafe(listed.join("\n"), EXCERPT_MAX_CHARS),
    codeSnippet: ordered.find((item) => item.codeSnippet !== null)?.codeSnippet ?? null,
    findingId: `${seatKey}::${rowKey}`,
    sourceHeadingKey:
      ordered.find((item) => item.sourceHeadingKey !== null)?.sourceHeadingKey ?? null,
    findingLabels: ordered.map(describe),
  };
}

function buildPlainCell(
  seatKey: string,
  rowKey: string,
  severity: CouncilCellSeverity,
  label: string,
  excerpt = "",
  sourceHeadingKey: string | null = null,
): CouncilMatrixCell {
  return {
    seatKey,
    severity,
    stance: stanceForSeverity(severity),
    label,
    excerpt,
    codeSnippet: null,
    findingId: `${seatKey}::${rowKey}`,
    sourceHeadingKey,
  };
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
  return createCouncilMatrixBuilder()(inputs, options);
}

/**
 * Returns a builder that hands back the previous matrix, by identity, until something the matrix
 * shows changes. Token, duration and phase ticks therefore cost one comparison per seat.
 */
export function createCouncilMatrixBuilder(): typeof buildCouncilMatrix {
  let analyses: ReadonlyArray<SeatAnalysis> = [];
  let signatures: ReadonlyArray<string> = [];
  let matrix: CouncilMatrixData | null = null;
  let unresolvedSeatCount = 0;
  return (inputs, options) => {
    const nextUnresolved = Math.max(0, Math.trunc(options?.unresolvedSeatCount ?? 0));
    const next = inputs.map(analyzeSeat);
    const nextSignatures = next.map(({ seat, unavailable, summary }) =>
      JSON.stringify([seat, unavailable, summary]),
    );
    if (
      matrix !== null &&
      nextUnresolved === unresolvedSeatCount &&
      next.length === analyses.length &&
      next.every(
        (analysis, index) =>
          analysis.content === analyses[index]!.content &&
          nextSignatures[index] === signatures[index],
      )
    ) {
      return matrix;
    }
    analyses = next;
    signatures = nextSignatures;
    unresolvedSeatCount = nextUnresolved;
    matrix = assembleMatrix(next, nextUnresolved);
    return matrix;
  };
}

function assembleMatrix(
  analyses: ReadonlyArray<SeatAnalysis>,
  unresolvedSeatCount: number,
): CouncilMatrixData {
  const reporting = analyses.filter((analysis) => analysis.unavailable === null);
  const reportingSeatKeys = new Set(reporting.map((analysis) => analysis.seat.key));

  const aligner = new TopicAligner();
  for (const { seat, content } of reporting) {
    for (const item of content?.items ?? []) {
      if (item.topicLabel !== null) aligner.add(seat.key, item.topicLabel, item);
    }
  }
  const topicRows = [...aligner.rows.values()];
  // Generic section titles that no two seats share say less than severity buckets do, but folding
  // named findings into a bucket would fake agreement between unrelated issues.
  const bucketMode =
    topicRows.length === 0 ||
    (reporting.length >= 2 &&
      !topicRows.some((row) => row.itemsBySeat.size >= 2) &&
      !reporting.some(({ content }) => content?.items.some((item) => item.structured)));

  const finalRows: Array<ReturnType<typeof finalizeRow>> = [];
  if (!bucketMode) {
    for (const row of topicRows) {
      const cells = analyses.map(({ seat, unavailable }) => {
        const items = row.itemsBySeat.get(seat.key);
        return items
          ? buildCellFromItems(seat.key, row.key, items, false)
          : buildPlainCell(seat.key, row.key, "na", unavailable ?? "Not raised");
      });
      finalRows.push(
        finalizeRow(row.key, row.label, cells, reportingSeatKeys, {
          sectionLabel: row.sectionLabel,
          fileAnchor: row.fileAnchor?.label ?? null,
        }),
      );
    }
    finalRows.sort(
      (left, right) =>
        councilSeverityRank(left.highestSeverity) - councilSeverityRank(right.highestSeverity) ||
        Number(right.hasDivergence) - Number(left.hasDivergence) ||
        right.coverage - left.coverage,
    );
  }

  const itemsInBucket = (content: SeatContent | null, bucket: CouncilBucketKey) =>
    (content?.items ?? []).filter(
      (item) =>
        (bucketMode || item.topicLabel === null) && councilBucketFor(item.severity) === bucket,
    );
  for (const bucket of BUCKET_ROWS) {
    const isSummary = bucket.key === "bucket:summary";
    const include = bucketMode
      ? reporting.length > 0
      : !isSummary &&
        reporting.some(({ content }) => itemsInBucket(content, bucket.key).length > 0);
    if (!include) continue;
    const cells = analyses.map(({ seat, unavailable, content, summary }) => {
      const items = itemsInBucket(content, bucket.key);
      const hasVerdict =
        unavailable === null || (seat.reportState === "partial" && seat.verdict.kind !== "neutral");
      if (isSummary && hasVerdict) {
        const text = summary ?? items.map((item) => item.headline).join(" · ");
        return buildPlainCell(
          seat.key,
          bucket.key,
          verdictSeverity(seat.verdict),
          seat.verdict.label,
          clip(text, EXCERPT_MAX_CHARS),
        );
      }
      if (items.length > 0) return buildCellFromItems(seat.key, bucket.key, items, true);
      const clearance = bucketMode ? content?.bucketClearances.get(bucket.key) : undefined;
      return clearance === undefined
        ? buildPlainCell(seat.key, bucket.key, "na", unavailable ?? "Not raised")
        : buildPlainCell(
            seat.key,
            bucket.key,
            "pass",
            clearance.label,
            clearance.excerpt,
            clearance.sourceHeadingKey,
          );
    });
    finalRows.push(finalizeRow(bucket.key, bucket.label, cells, reportingSeatKeys));
  }

  const scoredRows = finalRows.filter((row) => row.coverage > 0);
  let alignedPercent = 0;
  if (reporting.length >= 2 && scoredRows.length > 0) {
    const mean = scoredRows.reduce((sum, row) => sum + row.agreement, 0) / scoredRows.length;
    alignedPercent = Math.min(100, Math.max(0, Math.round(mean * 100)));
  }

  const substantiveSeatKeys = new Set<string>();
  for (const row of finalRows) {
    if (row.topicKey === "bucket:summary" || row.coverage === 0) continue;
    for (const { key } of reporting.map(({ seat }) => seat)) {
      if (row.cellsBySeatKey[key]!.stance !== "silent") substantiveSeatKeys.add(key);
    }
  }
  const seats = analyses.map(({ seat }) =>
    substantiveSeatKeys.has(seat.key) ? { ...seat, hasSubstantiveFinding: true } : seat,
  );
  const activeSeatCount =
    seats.filter((seat) => seat.reportState === "ready" && seat.hasSubstantiveFinding).length ||
    reportingSeatKeys.size;
  const rows = finalRows.map(
    ({ agreement: _agreement, coverage: _coverage, ...row }): CouncilMatrixTopicRow => ({
      ...row,
      activeSeatCount,
    }),
  );

  const splitVerdict =
    seats.some((seat) => hasCountedVerdict(seat) && seat.verdict.kind === "approve") &&
    seats.some((seat) => hasCountedVerdict(seat) && /^(?:block|changes)$/u.test(seat.verdict.kind));
  const blockerCount = rows.filter(
    (row) => row.topicKey !== "bucket:summary" && row.highestSeverity === "blocker",
  ).length;
  const divergenceCount = rows.filter((row) => row.hasDivergence).length;
  const roundSummary = buildCouncilRoundSummary({
    seats,
    rows,
    reportingSeatKeys,
    alignedPercent,
    splitVerdict,
    blockerCount,
    divergenceCount,
    unresolvedSeatCount,
  });
  return {
    seats,
    rows,
    alignedPercent,
    splitVerdict,
    blockerCount,
    divergenceCount,
    roundSummary,
  };
}

/** Partial seats still vote: analyzeSeat already dropped any approval read from a preview. */
function hasCountedVerdict(seat: CouncilMatrixSeat): boolean {
  return seat.reportState === "ready" || seat.reportState === "partial";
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
    if (seat.reportState === "ready") ready += 1;
    else if (seat.isLoadingReport) pending += 1;
    else missing += 1;
    if (!hasCountedVerdict(seat)) continue;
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
        hasCountedVerdict(seat) &&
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

  const prevByToken = new Map<string, number[]>();
  prevFindings.forEach((item, prevIndex) => {
    if (matchedPrev.has(prevIndex)) return;
    for (const token of new Set([...item.topicTokens, ...item.contentTokens])) {
      const list = prevByToken.get(token);
      if (list) list.push(prevIndex);
      else prevByToken.set(token, [prevIndex]);
    }
  });
  currFindings.forEach((currItem, currIndex) => {
    if (matchedCurr.has(currIndex)) return;
    const related = new Set(
      [...currItem.topicTokens, ...currItem.contentTokens].flatMap(
        (token) => prevByToken.get(token) ?? [],
      ),
    );
    related.forEach((prevIndex) => {
      const prevItem = prevFindings[prevIndex]!;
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

  // A previous seat we only partly read may already have raised an unmatched finding.
  const isNewUnknown = previous.seats.some(
    (seat) => seat.reportState === "partial" || seat.reportState === "pending",
  );
  const statusByTopicKey: Record<string, "persistent" | "new"> = {};
  let persistent = 0;
  let newCount = 0;
  currFindings.forEach((currItem, currIndex) => {
    if (matchedCurr.has(currIndex)) {
      persistent += 1;
      statusByTopicKey[currItem.rowKey] ??= "persistent";
    } else if (!isNewUnknown) {
      newCount += 1;
      statusByTopicKey[currItem.rowKey] = "new";
    }
  });

  const resolvedDeferred =
    current.roundSummary.counts.total === 0 ||
    current.roundSummary.counts.ready < current.roundSummary.counts.total;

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
      // Buckets have generic titles, so only there does the cell's own text name the finding.
      findingLabel:
        bestRow !== null && !bestRow.topicKey.startsWith("bucket:")
          ? bestRow.topicLabel
          : (bestCell?.label ?? seat.verdict.label),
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

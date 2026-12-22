import type {
  WireDelegatedStructuredResult,
  WireDelegatedVerdict,
} from "@hobotnica/contracts/cockpitWireTypes";
import { getT, type Translator } from "../i18n/index.ts";
import {
  councilItemsInBucket,
  parseCouncilReport,
  type CouncilVerdictKind,
} from "./councilReport.ts";
import { formatElapsedDuration } from "./elapsedTimer.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveProviderIdentityMeta } from "./providerOptions.ts";
import { nonEmptyString, truncatePreview } from "./valueHelpers.ts";

export {
  extractMarkdownHeadings,
  findMatchingHeadingKey,
  type CouncilVerdictKind,
  type MarkdownHeadingAnchor,
} from "./councilReport.ts";

export interface CouncilVerdictSummary {
  readonly label: string;
  readonly kind: CouncilVerdictKind;
  readonly blockersCount: number;
  readonly majorsCount: number;
  readonly minorsCount: number;
}

const DIGEST_MAX_CHARS = 6_000;
const DIGEST_MAX_ITEMS_PER_SEVERITY = 5;
const DIGEST_ITEM_MAX_CHARS = 180;
const DIGEST_EXCERPT_MAX_CHARS = 400;

export function parseCouncilVerdict(markdown: string | null | undefined): CouncilVerdictSummary {
  if (!markdown || markdown.trim().length === 0) {
    return { label: "Pending", kind: "neutral", blockersCount: 0, majorsCount: 0, minorsCount: 0 };
  }
  const { verdict, blockersCount, majorsCount, minorsCount } = parseCouncilReport(markdown);
  const counts = { blockersCount, majorsCount, minorsCount };
  if (verdict !== null) return { ...verdict, ...counts };
  if (blockersCount > 0) return { label: "BLOCK", kind: "block", ...counts };
  if (majorsCount > 0) return { label: "CHANGES REQUESTED", kind: "changes", ...counts };
  return { label: "Done", kind: "neutral", ...counts };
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
    const { items } = parseCouncilReport(seat.markdown);
    for (const [label, bucket] of [
      ["Blocker", "bucket:blockers"],
      ["Major", "bucket:majors"],
      ["Minor", "bucket:minor-risks"],
    ] as const) {
      const listed = councilItemsInBucket(items, bucket).slice(0, DIGEST_MAX_ITEMS_PER_SEVERITY);
      for (const { text } of listed) {
        lines.push(`- **[${label}]** ${truncatePreview(text, DIGEST_ITEM_MAX_CHARS) ?? text}`);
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

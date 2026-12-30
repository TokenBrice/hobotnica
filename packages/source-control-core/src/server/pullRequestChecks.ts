import type {
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const zonedDateTimePattern =
  /^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

// Parse whole seconds separately so sub-millisecond fractions keep their precision.
function timestampParts(value: string) {
  if (!zonedDateTimePattern.test(value)) return { time: Number.NaN, fraction: "" };
  const fraction = /\.(\d+)(?=Z$|[+-]\d{2}:\d{2}$)/i.exec(value);
  // Date can normalize impossible days. Check the calendar date before applying the offset.
  const datePart = value.split(/[Tt]/, 1)[0] ?? "";
  const date = DateTime.make(`${datePart}T00:00:00Z`);
  const parts = Option.isSome(date) ? DateTime.toPartsUtc(date.value) : null;
  const validDate =
    parts !== null &&
    parts.month === Number(datePart.slice(-5, -3)) &&
    parts.day === Number(datePart.slice(-2));
  return {
    time: validDate ? Date.parse(fraction ? value.replace(fraction[0], "") : value) : Number.NaN,
    fraction: fraction?.[1] ?? "",
  };
}

export function compareIsoTimestamps(left: string, right: string): number {
  const leftParts = timestampParts(left);
  const rightParts = timestampParts(right);
  if (Number.isNaN(leftParts.time) || Number.isNaN(rightParts.time)) {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (leftParts.time !== rightParts.time) return leftParts.time < rightParts.time ? -1 : 1;
  const precision = Math.max(leftParts.fraction.length, rightParts.fraction.length);
  const leftFraction = leftParts.fraction.padEnd(precision, "0");
  const rightFraction = rightParts.fraction.padEnd(precision, "0");
  return leftFraction < rightFraction ? -1 : leftFraction > rightFraction ? 1 : 0;
}

function isAtLeastAsNew(candidate: string | null, kept: string | null): boolean {
  if (candidate === null) return kept === null;
  if (kept === null) return true;
  return compareIsoTimestamps(candidate, kept) >= 0;
}

export function rollupCheckStatuses(
  statuses: ReadonlyArray<PullRequestCheckStatus>,
): PullRequestChecksState | null {
  if (statuses.length === 0) return null;
  if (statuses.includes("failure") || statuses.includes("cancelled")) return "failing";
  if (statuses.includes("pending") || statuses.includes("action-required")) return "pending";
  return statuses.includes("success") ? "passing" : null;
}

function sortChecks(checks: ReadonlyArray<PullRequestCheck>): ReadonlyArray<PullRequestCheck> {
  return checks.toSorted(
    (a, b) =>
      Number(b.status === "failure" || b.status === "cancelled") -
      Number(a.status === "failure" || a.status === "cancelled"),
  );
}

export interface CheckEntry {
  readonly check: PullRequestCheck;
  readonly workflowName: string | null;
  readonly at: string | null;
  // Hosts with one-second timestamps can date a final and an earlier status alike.
  readonly sequence?: number;
  /** Left out of `checks`, yet still counted when telling same-named checks of workflows apart. */
  readonly hidden?: boolean;
}

/**
 * Rollups repeat checks during reruns or overlapping runs, and checks carry no ids.
 * Identify checks by workflow plus name because different workflows may share job names.
 * A hidden entry never replaces a visible one, and still counts as its workflow's name, so
 * hiding it cannot rename a check that stays.
 */
export function resolveCheckEntries(entries: ReadonlyArray<CheckEntry>): {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly displayNameFor: (workflowName: string | null, name: string) => string;
} {
  const newestByCheck = new Map<string, CheckEntry>();
  for (const entry of entries) {
    if (entry.hidden === true) continue;
    const key = JSON.stringify([entry.workflowName ?? "", entry.check.name]);
    const kept = newestByCheck.get(key);
    if (kept !== undefined) {
      if (!isAtLeastAsNew(entry.at, kept.at)) continue;
      if (
        entry.sequence !== undefined &&
        kept.sequence !== undefined &&
        entry.sequence < kept.sequence &&
        isAtLeastAsNew(kept.at, entry.at)
      )
        continue;
    }
    newestByCheck.set(key, entry);
  }
  const survivors = [...newestByCheck.values()];
  const workflowsByName = new Map<string, Set<string>>();
  for (const entry of entries) {
    const workflows = workflowsByName.get(entry.check.name) ?? new Set<string>();
    workflows.add(entry.workflowName ?? "");
    workflowsByName.set(entry.check.name, workflows);
  }
  const displayNameFor = (workflowName: string | null, name: string): string =>
    (workflowName ?? "").length > 0 && (workflowsByName.get(name)?.size ?? 0) > 1
      ? `${workflowName} / ${name}`
      : name;
  return {
    checks: sortChecks(
      survivors.map((entry) =>
        displayNameFor(entry.workflowName, entry.check.name) === entry.check.name
          ? entry.check
          : { ...entry.check, name: displayNameFor(entry.workflowName, entry.check.name) },
      ),
    ),
    displayNameFor,
  };
}

export function dedupeChecks(entries: ReadonlyArray<CheckEntry>): ReadonlyArray<PullRequestCheck> {
  return resolveCheckEntries(entries).checks;
}

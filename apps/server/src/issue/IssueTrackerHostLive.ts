import type { IssueTrackerAccountId, IssueTrackerKind } from "@hobotnica/contracts";

/** The first account's name is stable across releases so a saved key survives upgrades. */
export function issueTrackerSecretName(
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null = null,
): string {
  const kind = Buffer.from(tracker, "utf8").toString("base64url");
  return accountId === null
    ? `issue-tracker-${kind}-token`
    : `issue-tracker-${kind}-account-${accountId}-token`;
}

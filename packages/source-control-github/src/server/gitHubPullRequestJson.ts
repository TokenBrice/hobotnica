import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { GraphQL } from "effect/graphql";
import type {
  PullRequestStackMembership,
  PullRequestActor,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestComment,
  PullRequestLabel,
  PullRequestMergeCapabilities,
  PullRequestMergeMethod,
  PullRequestMergeQueueRemoval,
  PullRequestOmittedFileStat,
  PullRequestMergeability,
  PullRequestReviewCommentDraft,
  PullRequestReviewDecision,
  PullRequestReviewPosition,
  PullRequestReviewThread,
  PullRequestReviewVerdict,
  PullRequestReviewerKind,
  PullRequestState,
  PullRequestThreadComment,
} from "@hobotnica/contracts";
import { quoteGitPatchPath } from "@hobotnica/shared/gitPatchPath";
import { decodeJsonResult } from "@hobotnica/shared/schemaJson";
import {
  dedupeChecks,
  resolveCheckEntries,
  rollupCheckStatuses,
  type CheckEntry,
} from "@hobotnica/source-control-core/server/pullRequestChecks";
import {
  gitHubActionsJobId,
  type ProviderChangeRequestSummary,
} from "@hobotnica/source-control-core/server/PullRequestProvider";

import {
  nextCursorOf,
  nodesOf,
  parseValidatedGitHubRepository,
  toActor,
  trimmed,
} from "./gitHubJsonHelpers.ts";
import type {
  PullRequestSummaryFields as SummarizedPullRequest,
  PullRequestSummaryWithStackRepositoryPullRequestPullRequest as SummarizedPullRequestWithStack,
  PullRequestWatchFingerprintRepositoryPullRequestPullRequest as WatchedPullRequest,
} from "./pullRequestBatches.graphql.ts";
import {
  PageInfo as ListingPageInfo,
  PullRequestList,
  PullRequestRow,
  PullRequestSearch,
} from "./pullRequestListings.graphql.ts";
import type { PullRequestActionSummary } from "./pullRequestMutations.graphql.ts";
import type {
  CheckContext,
  CheckContextWithoutRequired,
  PullRequestActivity,
  PullRequestCheckContexts,
  PullRequestCheckContextsWithoutRequired,
  PullRequestCore,
  PullRequestCoreWithoutRequired,
  PullRequestHeads,
  PullRequestSubject,
  ViewerPermissions,
} from "./pullRequestReads.graphql.ts";
import type {
  ReviewThreadComments,
  ReviewThreadPage,
  ReviewThreadPages,
  ReviewThreads,
  ThreadComment,
} from "./pullRequestReviews.graphql.ts";

interface ActorFields {
  readonly __typename?: string | undefined;
  readonly login?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
}

interface ListItemFields {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author?: ActorFields | null | undefined;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly state?: string | null | undefined;
  readonly isDraft?: boolean | undefined;
  readonly mergeable?: string | null | undefined;
  readonly reviewDecision?: string | null | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt?: string | null | undefined;
  readonly reviewRequests?: ReadonlyArray<ReviewRequestFields> | undefined;
  readonly latestReviews?: ReadonlyArray<LatestReviewFields> | undefined;
  readonly labels?: ReadonlyArray<LabelFields> | undefined;
  readonly statusCheckRollup?: ReadonlyArray<CheckFields> | null | undefined;
}

interface LabelFields {
  readonly name: string;
  readonly color?: string | null | undefined;
  readonly description?: string | null | undefined;
}

interface ReviewRequestFields {
  readonly login?: string | null | undefined;
  readonly slug?: string | null | undefined;
  readonly name?: string | null | undefined;
}

interface LatestReviewFields {
  readonly state?: string | null | undefined;
  readonly isMinimized?: boolean | undefined;
}

/** Run numbers count up per workflow file, whatever its name; database ids exceed int32. */
interface WorkflowRunFields {
  readonly event: string;
  readonly runNumber: number;
  readonly workflow: { readonly id: string };
}

/** Check runs use status/conclusion; commit statuses use a single state. */
interface CheckFields {
  /** The context's node id, which names one execution of the check. */
  readonly id?: string | null | undefined;
  readonly permalink?: string | undefined;
  readonly name?: string | null | undefined;
  readonly context?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly conclusion?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly detailsUrl?: string | null | undefined;
  readonly targetUrl?: string | null | undefined;
  /** Empty for app-owned runs; absent for commit statuses. */
  readonly workflowName?: string | null | undefined;
  /** Absent for commit statuses and app-owned runs. */
  readonly workflowRun?: WorkflowRunFields | null | undefined;
  /** The suite's status, which stays active between a run's jobs; absent for commit statuses. */
  readonly checkSuiteStatus?: string | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  /** Branch protection requires this check; asked for on github.com only. */
  readonly isRequired?: boolean | null | undefined;
}

interface PageInfoFields {
  readonly hasNextPage?: boolean | undefined;
  readonly endCursor?: string | null | undefined;
}

const RawWorkflowRunsSchema = Schema.Struct({
  total_count: Schema.optional(Schema.Int),
  workflow_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
      name: Schema.optional(Schema.NullOr(Schema.String)),
      html_url: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const RawPullRequestFileSchema = Schema.Struct({
  filename: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  patch: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Int)),
  deletions: Schema.optional(Schema.NullOr(Schema.Int)),
});

/** Search rejects first > 100 with EXCESSIVE_PAGINATION. */
export const PULL_REQUEST_SEARCH_MAX_ROWS = 100;

export function pageRows(rows: number): number {
  return Math.min(Math.max(Math.trunc(rows), 1), PULL_REQUEST_SEARCH_MAX_ROWS);
}

export function toPullRequestNodeId(result: {
  readonly repository: { readonly pullRequest: { readonly id: string } | null } | null;
}): string | null {
  return result.repository?.pullRequest?.id ?? null;
}

export function isSubjectOfPullRequest(result: PullRequestSubject.Result): boolean {
  const expected = result.repository?.pullRequest?.id ?? null;
  const node = result.node;
  const actual =
    node === null
      ? null
      : node.__typename === "IssueComment"
        ? (node.pullRequest?.id ?? null)
        : node.__typename === "PullRequestReviewComment"
          ? node.reviewCommentPullRequest.id
          : node.__typename === "PullRequestReview"
            ? node.reviewPullRequest.id
            : node.__typename === "PullRequestReviewThread"
              ? node.threadPullRequest.id
              : node.id;
  return expected !== null && actual !== null && expected === actual;
}

const ReviewSubmissionSchema = Schema.Struct({
  /** Without it GitHub records the review against whatever the head is when it arrives. */
  commit_id: Schema.optional(Schema.String),
  event: Schema.Literals(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
  body: Schema.String,
  comments: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      start_line: Schema.optional(Schema.Int),
      start_side: Schema.optional(Schema.Literals(["LEFT", "RIGHT"])),
      line: Schema.Int,
      side: Schema.Literals(["LEFT", "RIGHT"]),
      body: Schema.String,
    }),
  ),
});

const REVIEW_EVENTS: Record<PullRequestReviewVerdict, "COMMENT" | "APPROVE" | "REQUEST_CHANGES"> = {
  comment: "COMMENT",
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
};

function gitHubReviewPosition(position: PullRequestReviewPosition): {
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "RIGHT" };
    case "deleted":
      return { line: position.oldLine, side: "LEFT" };
    case "context":
      return position.side === "left"
        ? { line: position.oldLine, side: "LEFT" }
        : { line: position.newLine, side: "RIGHT" };
  }
}

export function buildReviewSubmission(input: {
  readonly verdict: PullRequestReviewVerdict;
  readonly body: string;
  readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
  readonly expectedHeadSha?: string | undefined;
}): typeof ReviewSubmissionSchema.Type {
  const comments = new Map<string, (typeof ReviewSubmissionSchema.Type)["comments"][number]>();
  for (const comment of input.comments) {
    const end = gitHubReviewPosition(comment.position);
    const start =
      comment.startPosition === undefined ? null : gitHubReviewPosition(comment.startPosition);
    // GitHub refuses a start that is the end itself, so a one-line range is sent as one line.
    const ranged = start !== null && (start.line !== end.line || start.side !== end.side);
    const anchor = {
      path: comment.path,
      ...(ranged ? { start_line: start.line, start_side: start.side } : {}),
      ...end,
    };
    // GitHub answers 500 when one review holds two comments at the same position, so drafts
    // sharing a position (range start included) are sent as one comment.
    const key = JSON.stringify(anchor);
    const previous = comments.get(key);
    const body = previous === undefined ? comment.body : `${previous.body}\n\n${comment.body}`;
    comments.set(key, { ...anchor, body });
  }
  return {
    ...(input.expectedHeadSha === undefined ? {} : { commit_id: input.expectedHeadSha }),
    event: REVIEW_EVENTS[input.verdict],
    body: input.body,
    comments: [...comments.values()],
  };
}

export interface GitHubPullRequestListItem {
  readonly stack?: PullRequestStackMembership;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly reviewDecision: PullRequestReviewDecision | null;
  readonly additions: number;
  readonly deletions: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly hasTeamReviewRequest: boolean;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly checksState: PullRequestChecksState | null;
}

export interface GitHubPullRequestDetail extends GitHubPullRequestListItem {
  readonly isCrossRepository?: boolean;
  readonly headRepositoryOwner: string | null;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headSha?: string | null;
  readonly baseSha?: string;
  readonly body: string;
  readonly changedFiles: number;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly checksInProgress?: boolean;
  readonly checksTruncated?: boolean;
  /** Required checks a newer run of their workflow has yet to report, by their listed names. */
  readonly supersededGateIds?: Readonly<Record<string, string>>;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
}

export interface GitHubWorkflowRunApproval {
  readonly pullRequestNumbers: ReadonlyArray<number>;
  readonly id: number;
  readonly name: string;
  readonly url: string | null;
}

export interface GitHubPullRequestHead {
  readonly number: number;
  readonly headSha: string;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryOwner: string | null;
}

export interface GitHubPullRequestActivity {
  readonly author: PullRequestActor | null;
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly truncated: boolean;
}

/** Defer unknown update access to the host; unknown authorship grants no author actions. */
function toPullRequestViewerFields(
  raw:
    | {
        readonly viewerCanUpdate?: boolean | undefined;
        readonly viewerDidAuthor?: boolean | undefined;
      }
    | null
    | undefined,
): { readonly canUpdate: boolean; readonly didAuthor: boolean } {
  return { canUpdate: raw?.viewerCanUpdate !== false, didAuthor: raw?.viewerDidAuthor === true };
}

interface RequestedTeamFields {
  readonly combinedSlug?: string | null | undefined;
  readonly teamName?: string | null | undefined;
  readonly teamAvatarUrl?: string | null | undefined;
}

/** org/slug avoids collisions with user logins and verdicts. */
function toRequestedTeam(raw: object | null | undefined): PullRequestActor | null {
  if (raw == null || !("combinedSlug" in raw)) return null;
  const team = raw as RequestedTeamFields;
  const login = trimmed(team.combinedSlug);
  return login === null
    ? null
    : { login, name: trimmed(team.teamName), avatarUrl: trimmed(team.teamAvatarUrl) };
}

function toState(raw: {
  readonly state?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
}): PullRequestState {
  if (trimmed(raw.mergedAt) !== null) return "merged";
  const state = raw.state?.trim().toUpperCase();
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  return "open";
}

function toMergeability(value: string | null | undefined): PullRequestMergeability {
  switch (value?.trim().toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    default:
      return "unknown";
  }
}

function toMergeMethod(value: string | null | undefined): PullRequestMergeMethod | undefined {
  switch (value?.trim().toUpperCase()) {
    case "MERGE":
      return "merge";
    case "SQUASH":
      return "squash";
    case "REBASE":
      return "rebase";
    default:
      return undefined;
  }
}

export function toPullRequestActionSummary(
  raw: PullRequestActionSummary | null | undefined,
): ProviderChangeRequestSummary | undefined {
  if (raw == null) return undefined;
  const autoMergeMethod = toMergeMethod(raw.autoMergeRequest?.mergeMethod);
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: toState(raw),
    isDraft: raw.isDraft,
    updatedAt: raw.updatedAt,
    mergedAt: trimmed(raw.mergedAt),
    closedAt: trimmed(raw.closedAt),
    author: toActor(raw.author),
    headSha: raw.headRefOid,
    autoMergeEnabled: raw.autoMergeRequest !== null,
    ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
  };
}

/**
 * Prefer GitHub's reviewDecision; only use latest reviews when it is absent (e.g. bot approvals).
 * A review a maintainer hid casts no verdict.
 */
function toReviewDecisionWithReviews(
  value: string | null | undefined,
  reviews: ReadonlyArray<LatestReviewFields> | undefined,
): PullRequestReviewDecision | null {
  const summarized = toReviewDecision(value);
  if (summarized === "approved" || summarized === "changes-requested") return summarized;
  const states = new Set(
    (reviews ?? [])
      .filter((review) => !review.isMinimized)
      .map((review) => review.state?.trim().toUpperCase() ?? ""),
  );
  if (states.has("CHANGES_REQUESTED")) return "changes-requested";
  if (summarized === null && states.has("APPROVED")) return "approved";
  return summarized;
}

function toReviewDecision(value: string | null | undefined): PullRequestReviewDecision | null {
  switch (value?.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return null;
  }
}

function toLabels(raw: ReadonlyArray<LabelFields> | undefined): ReadonlyArray<PullRequestLabel> {
  return (raw ?? []).flatMap((label) => {
    const name = trimmed(label.name);
    return name === null
      ? []
      : [{ name, color: trimmed(label.color), description: trimmed(label.description) }];
  });
}

function toReviewRequestLogins(
  raw: ReadonlyArray<ReviewRequestFields> | undefined,
): ReadonlyArray<string> {
  return (raw ?? []).flatMap((request) => {
    const login = trimmed(request.login);
    return login === null ? [] : [login];
  });
}

function hasTeamReviewRequest(raw: ReadonlyArray<ReviewRequestFields> | undefined): boolean {
  return (raw ?? []).some(
    (request) =>
      trimmed(request.login) === null &&
      (trimmed(request.slug) !== null || trimmed(request.name) !== null),
  );
}

function toCheckStatus(raw: CheckFields): PullRequestCheckStatus {
  const status = raw.status?.trim().toUpperCase();
  if (status !== undefined && status !== "COMPLETED" && status !== "") {
    return "pending";
  }
  switch ((raw.conclusion ?? raw.state)?.trim().toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "ACTION_REQUIRED":
      return "action-required";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "STARTUP_FAILURE":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "NEUTRAL":
      return "neutral";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    case "STALE":
    default:
      return "action-required";
  }
}

/** GitHub's sentinel for timestamps not reached yet. */
const UNSET_TIMESTAMP = "0001-01-01T00:00:00Z";

const STILL_RUNNING = "9999-12-31T23:59:59Z";

function realTimestamp(value: string | null | undefined): string | null {
  const at = trimmed(value);
  return at === null || at === UNSET_TIMESTAMP ? null : at;
}

function isNamelessCheck(raw: CheckFields): boolean {
  return trimmed(raw.name) === null && trimmed(raw.context) === null;
}

/**
 * Only these events' newer runs supersede older ones: other events can run one commit in different
 * scopes (a branch and a tag, dispatch inputs), so their runs replace nothing.
 */
const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** Suite states in which a run still has work to do; `WAITING` is a person's to do. */
const ACTIVE_CHECK_SUITE_STATUSES = new Set(["IN_PROGRESS", "QUEUED", "PENDING", "REQUESTED"]);

const PASSING_CHECK_STATUSES = new Set<PullRequestCheckStatus>(["success", "neutral", "skipped"]);

function suiteActive(check: CheckFields): boolean {
  return (
    check.checkSuiteStatus != null &&
    ACTIVE_CHECK_SUITE_STATUSES.has(check.checkSuiteStatus.toUpperCase()) &&
    toCheckStatus(check) !== "action-required"
  );
}

function hasChecksInProgress(raw: ReadonlyArray<CheckFields> | null | undefined): boolean {
  return (raw ?? []).some(suiteActive);
}

interface SupersededGate {
  readonly workflowName: string | null;
  readonly name: string;
  readonly runNumber: number;
  readonly id: string;
}

/**
 * A newer pull request run of a workflow supersedes the older one's cancelled checks, whose names
 * can differ (an unexpanded matrix), and while still going it hides the older run's passing checks
 * it has not reported: a required one waits as pending and goes back by name and id, an optional
 * one is hidden yet keeps its name. Only the newest run to report a check stands for it.
 */
function toCheckEntries(raw: ReadonlyArray<CheckFields> | null | undefined): {
  readonly entries: ReadonlyArray<CheckEntry>;
  readonly superseded: ReadonlyMap<string, SupersededGate>;
} {
  const checks = raw ?? [];
  const lineageOf = (run: WorkflowRunFields) => `${run.workflow.id} ${run.event}`;
  const newestRunNumber = new Map<string, number>();
  const newestRunActive = new Set<string>();
  const newestRunCheckNames = new Map<string, Set<string>>();
  const note = (key: string, runNumber: number) => {
    if (runNumber > (newestRunNumber.get(key) ?? Number.NEGATIVE_INFINITY)) {
      newestRunNumber.set(key, runNumber);
    }
  };
  for (const check of checks) {
    const run = check.workflowRun;
    if (run == null || !PULL_REQUEST_EVENTS.has(run.event)) continue;
    note(lineageOf(run), run.runNumber);
    note(`${lineageOf(run)} ${trimmed(check.name) ?? ""}`, run.runNumber);
  }
  for (const check of checks) {
    const run = check.workflowRun;
    if (run == null || !PULL_REQUEST_EVENTS.has(run.event)) continue;
    const lineage = lineageOf(run);
    if (run.runNumber !== newestRunNumber.get(lineage)) continue;
    if (toCheckStatus(check) === "pending" || suiteActive(check)) newestRunActive.add(lineage);
    const name = trimmed(check.name);
    if (name === null) continue;
    const names = newestRunCheckNames.get(lineage) ?? new Set<string>();
    names.add(name);
    newestRunCheckNames.set(lineage, names);
  }
  const superseded = new Map<string, SupersededGate>();
  const entries: CheckEntry[] = [];
  for (const check of checks) {
    const name = trimmed(check.name) ?? trimmed(check.context);
    if (name === null) continue;
    const status = toCheckStatus(check);
    const observationId = trimmed(check.id);
    const checkRunId =
      /[?&]check_run_id=(\d+)(?:[&#]|$)/u.exec(check.permalink ?? "")?.[1] ??
      gitHubActionsJobId(check.permalink ?? null) ??
      undefined;
    const run = check.workflowRun;
    const workflowName = trimmed(check.workflowName);
    const pullRequestRun = run != null && PULL_REQUEST_EVENTS.has(run.event) ? run : null;
    let hidden = false;
    if (status === "cancelled" && pullRequestRun != null) {
      // Branch protection names required checks, so only a newer same-name check replaces one.
      const replacedBy =
        check.isRequired === true
          ? `${lineageOf(pullRequestRun)} ${name}`
          : lineageOf(pullRequestRun);
      if (pullRequestRun.runNumber < (newestRunNumber.get(replacedBy) ?? pullRequestRun.runNumber))
        hidden = true;
    }
    const sequence = run?.runNumber;
    const entry: CheckEntry = {
      check: {
        name,
        status,
        description: trimmed(check.description),
        url: trimmed(check.detailsUrl) ?? trimmed(check.targetUrl),
        ...(observationId === null ? {} : { observationId }),
        ...(checkRunId === undefined ? {} : { checkRunId }),
        ...(typeof check.isRequired === "boolean" ? { required: check.isRequired } : {}),
      },
      workflowName,
      at:
        status === "pending"
          ? STILL_RUNNING
          : (realTimestamp(check.completedAt) ?? realTimestamp(check.startedAt)),
      ...(sequence === undefined ? {} : { sequence }),
    };
    // A superseded cancellation is left out, yet still claims its name for its workflow, so
    // hiding it cannot rename a same-named check of another workflow that stays.
    if (hidden) {
      entries.push({ ...entry, hidden: true });
      continue;
    }
    if (pullRequestRun != null) {
      const lineage = lineageOf(pullRequestRun);
      const supersededRun =
        pullRequestRun.runNumber < (newestRunNumber.get(lineage) ?? pullRequestRun.runNumber);
      if (
        supersededRun &&
        newestRunActive.has(lineage) &&
        newestRunCheckNames.get(lineage)?.has(name) !== true &&
        PASSING_CHECK_STATUSES.has(status)
      ) {
        if (check.isRequired !== true) {
          entries.push({ ...entry, hidden: true });
          continue;
        }
        const newestForCheck =
          newestRunNumber.get(`${lineage} ${name}`) ?? pullRequestRun.runNumber;
        if (pullRequestRun.runNumber === newestForCheck) {
          const id = observationId ?? checkRunId;
          const key = JSON.stringify([workflowName ?? "", name]);
          if (
            id !== undefined &&
            pullRequestRun.runNumber >= (superseded.get(key)?.runNumber ?? Number.NEGATIVE_INFINITY)
          ) {
            superseded.set(key, { workflowName, name, runNumber: pullRequestRun.runNumber, id });
          }
          entries.push({
            check: {
              name,
              status: "pending",
              description: "Waiting for a newer workflow run.",
              url: null,
              required: true,
            },
            workflowName,
            at: STILL_RUNNING,
            ...(sequence === undefined ? {} : { sequence }),
          });
          continue;
        }
      }
    }
    entries.push(entry);
  }
  return { entries, superseded };
}

/**
 * The state of the checks read. A failure outranks anything still running or unread. `rollupState`
 * is GitHub's own rollup over every context, which says what a read that stopped short left
 * unread: a complete success vouches for the pages not read, a failure may sit past the last one,
 * and pending or expected checks are still going though no check read says so.
 */
function resolveChecksState(
  visible: PullRequestChecksState | null,
  hasActiveSuite: boolean,
  truncated: boolean,
  rollupState: string | null | undefined,
): {
  readonly checksState: PullRequestChecksState | null;
  readonly checksInProgress: boolean;
  readonly checksTruncated: boolean;
} {
  let checksInProgress = hasActiveSuite;
  let checksTruncated = truncated;
  let checksState: PullRequestChecksState | null =
    visible === "failing"
      ? "failing"
      : hasActiveSuite && (visible === "passing" || visible === null)
        ? "pending"
        : visible;
  if (!truncated) return { checksState, checksInProgress, checksTruncated };
  switch (trimmed(rollupState)?.toUpperCase() ?? null) {
    case "SUCCESS":
      if (!hasActiveSuite && visible !== "failing" && visible !== "pending") {
        checksState = "passing";
        checksTruncated = false;
      }
      break;
    case "FAILURE":
    case "ERROR":
      checksState = "failing";
      break;
    case "PENDING":
    case "EXPECTED":
      checksInProgress = true;
      checksState = visible === "failing" ? "failing" : "pending";
      break;
    default:
      checksState = visible === "failing" ? "failing" : "pending";
  }
  return { checksState, checksInProgress, checksTruncated };
}

/** Listing rows carry GitHub's rollup of each commit as bare states. */
function rollupChecksState(
  raw: ReadonlyArray<CheckFields> | null | undefined,
): PullRequestChecksState | null {
  const visible = rollupCheckStatuses([
    ...toChecks(raw).map((check) => check.status),
    ...(raw ?? []).filter(isNamelessCheck).map((check) => toCheckStatus(check)),
  ]);
  return resolveChecksState(visible, hasChecksInProgress(raw), false, undefined).checksState;
}

function toChecks(
  raw: ReadonlyArray<CheckFields> | null | undefined,
): ReadonlyArray<PullRequestCheck> {
  return dedupeChecks(toCheckEntries(raw).entries);
}

function visibleChecksState(
  checks: ReadonlyArray<PullRequestCheck>,
  raw: ReadonlyArray<CheckFields> | null | undefined,
): PullRequestChecksState | null {
  return rollupCheckStatuses([
    ...checks.map((check) => check.status),
    ...(raw ?? []).filter(isNamelessCheck).map((check) => toCheckStatus(check)),
  ]);
}

function summarizeChecks(
  raw: ReadonlyArray<CheckFields> | null | undefined,
  truncated: boolean,
  rollupState: string | null | undefined,
): {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly checksState: PullRequestChecksState | null;
  readonly checksInProgress: boolean;
  readonly checksTruncated: boolean;
  readonly supersededGateIds: Readonly<Record<string, string>>;
} {
  const { entries, superseded } = toCheckEntries(raw);
  const { checks: visible, displayNameFor } = resolveCheckEntries(entries);
  const visibleState = visibleChecksState(visible, raw);
  const state = resolveChecksState(visibleState, hasChecksInProgress(raw), truncated, rollupState);
  return {
    // A failure the rollup reports past the read limit must fail the read, or it reads as success.
    checks:
      state.checksTruncated && state.checksState === "failing" && visibleState !== "failing"
        ? [
            {
              name: "Checks beyond read limit",
              status: "failure",
              description: "GitHub reported a failing check beyond the first 1,000 check contexts.",
              url: null,
            },
            ...visible,
          ]
        : visible,
    supersededGateIds: Object.fromEntries(
      [...superseded.values()].map((gate) => [
        displayNameFor(gate.workflowName, gate.name),
        gate.id,
      ]),
    ),
    ...state,
  };
}

function isReviewVerdict(reviewState: string | null): boolean {
  switch (reviewState?.toUpperCase()) {
    case "APPROVED":
    case "CHANGES_REQUESTED":
    case "DISMISSED":
      return true;
    default:
      return false;
  }
}

interface RemarkFields {
  readonly id: string;
  readonly lastEditedAt: string | null;
  readonly author: ActorFields | null;
  readonly body: string;
  readonly url: string | null;
  readonly isMinimized: boolean;
}

// Hidden (minimized) remarks are left out, as github.com collapses them: a maintainer marked them
// spam, off-topic, or outdated, and they should not reach readers or agents.
function toComments(raw: {
  readonly comments: ReadonlyArray<RemarkFields & { readonly createdAt: string }>;
  readonly reviews: ReadonlyArray<
    RemarkFields & { readonly state: string; readonly submittedAt: string | null }
  >;
}): ReadonlyArray<PullRequestComment> {
  const issueComments = raw.comments
    .filter((comment) => !comment.isMinimized)
    .map((comment): PullRequestComment => ({
      id: comment.id,
      kind: "issue-comment",
      author: toActor(comment.author),
      body: comment.body ?? "",
      createdAt: comment.createdAt,
      editedAt: comment.lastEditedAt ?? null,
      url: trimmed(comment.url),
      path: null,
      reviewState: null,
    }));
  // Bodiless COMMENTED reviews only hold line comments read separately.
  const reviews = raw.reviews.flatMap((review): ReadonlyArray<PullRequestComment> => {
    const submittedAt = trimmed(review.submittedAt);
    const reviewState = trimmed(review.state);
    if (
      review.isMinimized ||
      submittedAt === null ||
      ((review.body ?? "").trim().length === 0 && !isReviewVerdict(reviewState))
    ) {
      return [];
    }
    return [
      {
        id: review.id,
        kind: "review",
        author: toActor(review.author),
        body: review.body ?? "",
        createdAt: submittedAt,
        editedAt: review.lastEditedAt ?? null,
        url: trimmed(review.url),
        path: null,
        reviewState,
      },
    ];
  });
  return [...issueComments, ...reviews].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

function toListItem(
  raw: ListItemFields,
  checksState: PullRequestChecksState | null = rollupChecksState(raw.statusCheckRollup),
): GitHubPullRequestListItem {
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: toActor(raw.author),
    headBranch: raw.headRefName,
    baseBranch: raw.baseRefName,
    state: toState(raw),
    isDraft: raw.isDraft ?? false,
    mergeability: toMergeability(raw.mergeable),
    reviewDecision: toReviewDecisionWithReviews(raw.reviewDecision, raw.latestReviews),
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    reviewRequestLogins: toReviewRequestLogins(raw.reviewRequests),
    hasTeamReviewRequest: hasTeamReviewRequest(raw.reviewRequests),
    labels: toLabels(raw.labels),
    checksState,
  };
}

interface DetailFields extends ListItemFields {
  readonly isCrossRepository?: boolean | undefined;
  readonly headRepositoryOwner?: { readonly login: string } | null | undefined;
  readonly headRefOid?: string | null | undefined;
  readonly baseRefOid?: string | undefined;
  readonly body?: string | undefined;
  readonly changedFiles?: number | undefined;
  readonly closedAt?: string | null | undefined;
  readonly autoMergeRequest?:
    | { readonly mergeMethod?: string | null | undefined }
    | null
    | undefined;
}

function toDetail(
  raw: DetailFields,
  options: { readonly checksTruncated: boolean; readonly rollupState: string | null },
): GitHubPullRequestDetail {
  const autoMergeMethod = toMergeMethod(raw.autoMergeRequest?.mergeMethod);
  const baseSha = trimmed(raw.baseRefOid);
  const summary = summarizeChecks(
    raw.statusCheckRollup,
    options.checksTruncated,
    options.rollupState,
  );
  return {
    ...toListItem(raw, summary.checksState),
    ...(typeof raw.isCrossRepository === "boolean"
      ? { isCrossRepository: raw.isCrossRepository }
      : {}),
    headRepositoryOwner: trimmed(raw.headRepositoryOwner?.login),
    headSha: trimmed(raw.headRefOid),
    ...(baseSha === null ? {} : { baseSha }),
    body: raw.body ?? "",
    changedFiles: raw.changedFiles ?? 0,
    mergedAt: trimmed(raw.mergedAt),
    closedAt: trimmed(raw.closedAt),
    checks: summary.checks,
    ...(summary.checksInProgress ? { checksInProgress: true } : {}),
    ...(summary.checksTruncated ? { checksTruncated: true } : {}),
    ...(Object.keys(summary.supersededGateIds).length > 0
      ? { supersededGateIds: summary.supersededGateIds }
      : {}),
    ...(raw.autoMergeRequest === undefined
      ? {}
      : { autoMergeEnabled: raw.autoMergeRequest !== null }),
    ...(autoMergeMethod === undefined ? {} : { autoMergeMethod }),
  };
}

const decodeUnknownList = decodeJsonResult(Schema.Array(Schema.Unknown));
const decodeWorkflowRuns = decodeJsonResult(RawWorkflowRunsSchema);
const decodeFileEntry = Schema.decodeUnknownExit(RawPullRequestFileSchema);
const decodeRow = Schema.decodeUnknownExit(PullRequestRow);

/** Decode rows individually so one invalid node cannot blank the entire listing. */
const LenientRows = Schema.Struct({
  pageInfo: ListingPageInfo,
  nodes: Schema.NullOr(Schema.Array(Schema.Unknown)),
});

export const LenientPullRequestSearch = GraphQL.query(PullRequestSearch.name, {
  document: PullRequestSearch.document,
  variables: PullRequestSearch.variables,
  result: Schema.Struct({ search: LenientRows }),
});

export const LenientPullRequestList = GraphQL.query(PullRequestList.name, {
  document: PullRequestList.document,
  variables: PullRequestList.variables,
  result: Schema.Struct({
    repository: Schema.NullOr(Schema.Struct({ pullRequests: LenientRows })),
  }),
});

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

/** Count skipped invalid rows in rawCount to avoid ending pagination early. */
export function toPullRequestRows(
  connection:
    | { readonly pageInfo: PageInfoFields; readonly nodes: ReadonlyArray<unknown> | null }
    | null
    | undefined,
): {
  readonly rows: ReadonlyArray<{
    readonly item: GitHubPullRequestListItem;
    readonly repository: string | null;
  }>;
  readonly rawCount: number;
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
} {
  const nodes = connection?.nodes ?? [];
  return {
    rows: nodes.flatMap((entry) => toRow(entry) ?? []),
    rawCount: nodes.length,
    hasNextPage: connection?.pageInfo.hasNextPage === true,
    endCursor: nextCursorOf(connection?.pageInfo),
  };
}

function toRow(
  entry: unknown,
): { readonly item: GitHubPullRequestListItem; readonly repository: string | null } | null {
  const decodedNode = decodeRow(entry);
  if (!Exit.isSuccess(decodedNode)) return null;
  const node = decodedNode.value;
  const reviewRequests = nodesOf(node.reviewRequests).flatMap(
    (request): ReadonlyArray<ReviewRequestFields> => {
      const reviewer = request.requestedReviewer;
      if (reviewer === null) return [];
      const login = "login" in reviewer ? trimmed(reviewer.login) : null;
      if (login !== null) return [{ login }];
      const slug = "slug" in reviewer ? trimmed(reviewer.slug) : null;
      return slug === null ? [] : [{ slug }];
    },
  );
  return {
    item: toListItem({
      ...node,
      latestReviews: nodesOf(node.latestReviews),
      reviewRequests,
      labels: nodesOf(node.labels),
      statusCheckRollup: rollupStates(node.commits),
    }),
    repository: trimmed(node.repository.nameWithOwner),
  };
}

function rollupStates(commits: {
  readonly nodes: ReadonlyArray<{
    readonly commit: { readonly statusCheckRollup: { readonly state: string } | null };
  } | null> | null;
}): ReadonlyArray<CheckFields> {
  return nodesOf(commits).flatMap((commitNode) => {
    const state = trimmed(commitNode.commit.statusCheckRollup?.state);
    return state === null ? [] : [{ state }];
  });
}

export interface GitHubPullRequestSearchItem extends GitHubPullRequestListItem {
  readonly repository: string;
}

export function toStackMembership(raw: {
  readonly stack?: {
    readonly number: number;
    readonly size: number;
    readonly baseRefName: string;
  } | null;
  readonly stackEntry?: { readonly position: number } | null;
}): PullRequestStackMembership | undefined {
  return raw.stack && raw.stackEntry
    ? {
        number: raw.stack.number,
        size: raw.stack.size,
        base: raw.stack.baseRefName,
        position: raw.stackEntry.position,
      }
    : undefined;
}

/** Invalid selectors can fail an entire aliased request, not just their own lookup. */
export function pullRequestLookup(changeRequest: {
  readonly repository: string;
  readonly number: number;
}): { readonly owner: string; readonly name: string; readonly number: number } | null {
  const parsed = parseValidatedGitHubRepository(changeRequest.repository);
  if (parsed === null) return null;
  const { number } = changeRequest;
  return Number.isSafeInteger(number) && number > 0 && number <= 2_147_483_647
    ? { ...parsed, number }
    : null;
}

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly baseSha?: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly closedAt: string | null;
  readonly mergedAt: string | null;
  readonly updatedAt: string;
  readonly author: PullRequestActor | null;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly reviewDecision: PullRequestReviewDecision | null;
  readonly checksState: PullRequestChecksState | null;
  readonly mergeability: PullRequestMergeability;
  /** Null means no stack; absent means not requested. */
  readonly stack?: PullRequestStackMembership | null;
}

export function toPullRequestSummary(
  pr: SummarizedPullRequest | SummarizedPullRequestWithStack,
): GitHubPullRequestSummary {
  const baseSha = trimmed(pr.baseRefOid);
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    headBranch: pr.headRefName,
    baseBranch: pr.baseRefName,
    ...(baseSha === null ? {} : { baseSha }),
    state: toState(pr),
    isDraft: pr.isDraft,
    closedAt: trimmed(pr.closedAt),
    mergedAt: trimmed(pr.mergedAt),
    updatedAt: pr.updatedAt,
    author: toActor(pr.author),
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    reviewDecision: toReviewDecisionWithReviews(pr.reviewDecision, nodesOf(pr.latestReviews)),
    checksState: rollupChecksState(rollupStates(pr.commits)),
    mergeability: toMergeability(pr.mergeable),
    ...("stack" in pr && pr.stack !== undefined ? { stack: toStackMembership(pr) ?? null } : {}),
  };
}

export interface GitHubPullRequestWatchFingerprint {
  readonly status: string;
  readonly remarks: string;
}

type WatchedThread = NonNullable<NonNullable<WatchedPullRequest["reviewThreads"]["nodes"]>[number]>;
type EditedConnection =
  | WatchedPullRequest["comments"]
  | WatchedPullRequest["reviews"]
  | WatchedThread["comments"];
type StateCounts = ReadonlyArray<{ readonly state: string; readonly count: number }> | null;

const newestEdit = (connection: EditedConnection) =>
  (connection?.nodes ?? []).reduce(
    (newest, node) =>
      node?.lastEditedAt != null && node.lastEditedAt > newest ? node.lastEditedAt : newest,
    "",
  );

const stateCounts = (counts: StateCounts) =>
  (counts ?? [])
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${state}:${count}`)
    .toSorted()
    .join(",");

const threadFingerprint = ({ isResolved, comments }: WatchedThread) =>
  `${isResolved ? "r" : "o"}${comments.totalCount}@${newestEdit(comments)}`;

export function toPullRequestWatchFingerprint(
  pr: WatchedPullRequest,
): GitHubPullRequestWatchFingerprint {
  const contexts = pr.commits.nodes?.[0]?.commit.statusCheckRollup?.contexts;
  return {
    status: [
      pr.state,
      pr.mergeable,
      pr.headRefOid,
      stateCounts(contexts?.checkRunCountsByState ?? null),
      stateCounts(contexts?.statusContextCountsByState ?? null),
      pr.mergeQueueRemovals?.filteredCount ?? 0,
    ].join(" "),
    remarks: [
      pr.comments.totalCount,
      newestEdit(pr.comments),
      pr.reviews?.totalCount ?? 0,
      newestEdit(pr.reviews),
      pr.reviewThreads.totalCount,
      nodesOf(pr.reviewThreads).map(threadFingerprint).join(","),
    ].join(" "),
  };
}

export interface GitHubPullRequestCore extends GitHubPullRequestDetail {
  readonly mergeQueueRemoval?: PullRequestMergeQueueRemoval;
  readonly maintainerCanModify: boolean;
  readonly canEditMaintainerEdits: boolean;
  readonly mergeCommitSha?: string | null;
  readonly mergedBy?: PullRequestActor | null;
  readonly reviewRequestTeams: ReadonlyArray<PullRequestActor>;
  readonly viewerAccess: GitHubViewerAccess & GitHubRepositoryAccess;
  readonly comparison: GitHubBaseComparison | null;
  readonly checksTruncated: boolean;
  /** The head's workflow runs, when they came with the checks. Absent, they are still to be read. */
  readonly workflowRuns?: GitHubHeadWorkflowRuns | undefined;
}

export interface GitHubHeadWorkflowRuns {
  readonly awaitingApproval: boolean;
  readonly unfinished: ReadonlyArray<GitHubWorkflowRunApproval>;
}

/** What a read of the checks alone answers. */
export type GitHubPullRequestChecksRead = Pick<
  GitHubPullRequestCore,
  | "state"
  | "headSha"
  | "headBranch"
  | "headRepositoryOwner"
  | "isCrossRepository"
  | "checks"
  | "workflowRuns"
>;

type CoreRequestedReviewer = NonNullable<
  NonNullable<
    NonNullable<NonNullable<PullRequestCore.Result["repository"]>["pullRequest"]>["reviewRequests"]
  >["nodes"]
>[number];

export function toPullRequestCore(
  result: PullRequestCore.Result | PullRequestCoreWithoutRequired.Result,
): GitHubPullRequestCore | null {
  const repository = result.repository;
  const pr = repository?.pullRequest;
  if (repository == null || pr == null) return null;
  const rollup = nodesOf(pr.commits)[0]?.commit.statusCheckRollup;
  const contexts = rollup?.contexts;
  const removal = nodesOf(pr.mergeQueueRemovals).at(-1);
  const detail = toDetail(
    {
      ...pr,
      latestReviews: [],
      reviewRequests: nodesOf(pr.reviewRequests).flatMap(
        ({ requestedReviewer }: NonNullable<CoreRequestedReviewer>) =>
          requestedReviewer === null
            ? []
            : [
                {
                  login: "login" in requestedReviewer ? requestedReviewer.login : null,
                  slug: "slug" in requestedReviewer ? requestedReviewer.slug : null,
                  name:
                    "teamName" in requestedReviewer
                      ? requestedReviewer.teamName
                      : "name" in requestedReviewer
                        ? requestedReviewer.name
                        : null,
                },
              ],
      ),
      labels: nodesOf(pr.labels),
      statusCheckRollup: toCheckContexts(nodesOf(contexts)),
    },
    {
      checksTruncated: contexts?.pageInfo.hasNextPage === true,
      rollupState: rollup?.state ?? null,
    },
  );
  return {
    ...(removal === undefined || !("id" in removal)
      ? {}
      : {
          mergeQueueRemoval: {
            id: removal.id,
            removedAt: removal.createdAt,
            reason: trimmed(removal.reason),
          },
        }),
    reviewRequestTeams: nodesOf(pr.reviewRequests).flatMap(
      ({ requestedReviewer }) => toRequestedTeam(requestedReviewer) ?? [],
    ),
    ...detail,
    headRepositoryNameWithOwner: trimmed(pr.headRepository?.nameWithOwner),
    maintainerCanModify: pr.maintainerCanModify,
    canEditMaintainerEdits:
      pr.state === "OPEN" &&
      pr.isCrossRepository &&
      pr.viewerDidAuthor &&
      pr.headRepositoryOwner?.__typename === "User" &&
      pr.headRepository !== null &&
      pr.headRef !== null,
    mergeCommitSha: trimmed(pr.mergeCommit?.oid),
    mergedBy: toActor(pr.mergedBy),
    viewerAccess: {
      canWrite: toCanWrite(repository.viewerPermission),
      canDeleteBranch: toCanWrite(pr.headRepository?.viewerPermission) && pr.headRef !== null,
      canTriage: toCanTriage(repository.viewerPermission),
      ...toPullRequestViewerFields(pr),
      canMergeNow: IMMEDIATELY_MERGEABLE.has(pr.mergeStateStatus),
      mergeCapabilities: {
        merge: repository.mergeCommitAllowed,
        squash: repository.squashMergeAllowed,
        rebase: repository.rebaseMergeAllowed,
      },
      autoMergeAllowed: repository.autoMergeAllowed,
    },
    comparison:
      pr.state !== "OPEN" || pr.baseRef?.compare == null
        ? null
        : {
            behindBy: pr.baseRef.compare.behindBy,
            viewerCanUpdate: pr.viewerCanUpdateBranch,
          },
    checksTruncated: detail.checksTruncated === true,
  };
}

export interface GitHubWorkflowRunPage {
  readonly runs: ReadonlyArray<GitHubWorkflowRunApproval>;
  readonly rawCount: number;
}

export function decodeWorkflowRunsJson(
  raw: string,
): Result.Result<GitHubWorkflowRunPage, DecodeFailure> {
  const decoded = decodeWorkflowRuns(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed({
    runs: decoded.success.workflow_runs.map((run) => ({
      pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
      id: run.id,
      name: trimmed(run.name) ?? `Workflow run ${run.id}`,
      url: trimmed(run.html_url),
    })),
    rawCount: decoded.success.workflow_runs.length,
  });
}

// Approval-gated runs (action_required) are read separately as action-required checks.
const UNFINISHED_WORKFLOW_RUN_STATUSES = new Set([
  "requested",
  "queued",
  "pending",
  "waiting",
  "in_progress",
]);

/** Workflow runs GitHub has not finished, which may have no check runs on the head yet. */
export function decodeUnfinishedWorkflowRunsJson(raw: string): Result.Result<
  GitHubWorkflowRunPage & {
    readonly totalCount: number | undefined;
    readonly ids: ReadonlyArray<number>;
  },
  DecodeFailure
> {
  const decoded = decodeWorkflowRuns(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  return Result.succeed({
    totalCount: decoded.success.total_count,
    ids: decoded.success.workflow_runs.map((run) => run.id),
    rawCount: decoded.success.workflow_runs.length,
    runs: decoded.success.workflow_runs
      .filter((run) => UNFINISHED_WORKFLOW_RUN_STATUSES.has(run.status ?? ""))
      .map((run) => ({
        pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
        id: run.id,
        name: trimmed(run.name) ?? `Workflow run ${run.id}`,
        url: trimmed(run.html_url),
      })),
  });
}

export const workflowRunIdOf = (url: string | null) =>
  url?.match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? null;

type HeadWorkflowRunSuites = NonNullable<
  NonNullable<
    NonNullable<
      NonNullable<
        NonNullable<PullRequestCheckContexts.Result["repository"]>["pullRequest"]
      >["commits"]["nodes"]
    >[number]
  >["commit"]["checkSuites"]
>;

/**
 * The same runs from the check suites of the head commit. Undefined unless the suites are complete
 * and name every run: GitHub withholds a run from a credential that cannot read Actions.
 */
export function toHeadWorkflowRuns(
  result: PullRequestCheckContexts.Result | PullRequestCheckContextsWithoutRequired.Result,
): GitHubHeadWorkflowRuns | undefined {
  const commit = nodesOf(result.repository?.pullRequest?.commits)[0]?.commit;
  const suites: HeadWorkflowRunSuites | null | undefined =
    commit !== undefined && "checkSuites" in commit
      ? (commit.checkSuites as HeadWorkflowRunSuites | null | undefined)
      : undefined;
  const nodes = nodesOf(suites);
  if (suites == null || nodes.length !== suites.totalCount) return undefined;
  const unfinished: GitHubWorkflowRunApproval[] = [];
  let awaitingApproval = false;
  for (const { status, conclusion, workflowRun: run } of nodes) {
    if (run === null) return undefined;
    awaitingApproval ||= conclusion === "ACTION_REQUIRED";
    if (!UNFINISHED_WORKFLOW_RUN_STATUSES.has(status.toLowerCase())) continue;
    const id = Number(workflowRunIdOf(run.url));
    if (!Number.isSafeInteger(id) || id <= 0) return undefined;
    unfinished.push({
      pullRequestNumbers: [],
      id,
      name: trimmed(run.workflow.name) ?? `Workflow run ${id}`,
      url: run.url,
    });
  }
  return { awaitingApproval, unfinished };
}

export function toPullRequestHeads(result: PullRequestHeads.Result): {
  readonly heads: ReadonlyArray<GitHubPullRequestHead>;
  readonly nextCursor: string | null;
} {
  const connection = result.repository?.pullRequests;
  return {
    heads: nodesOf(connection).map((pullRequest) => ({
      number: pullRequest.number,
      headSha: pullRequest.headRefOid,
      isCrossRepository: pullRequest.isCrossRepository,
      headRepositoryOwner: trimmed(pullRequest.headRepositoryOwner?.login),
    })),
    nextCursor: nextCursorOf(connection?.pageInfo),
  };
}

export interface GitHubPullRequestActivityPage {
  readonly author?: PullRequestActor | null;
  readonly remarks: ReadonlyArray<PullRequestComment>;
  readonly nextCommentsCursor: string | null;
  readonly nextReviewsCursor: string | null;
}

export function toPullRequestActivityPage(
  result: PullRequestActivity.Result,
): GitHubPullRequestActivityPage | null {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  return {
    ...(pr.author === undefined ? {} : { author: toActor(pr.author) }),
    remarks: toComments({ comments: nodesOf(pr.comments), reviews: nodesOf(pr.reviews) }),
    nextCommentsCursor: nextCursorOf(pr.comments?.pageInfo),
    nextReviewsCursor: nextCursorOf(pr.reviews?.pageInfo),
  };
}

/** A check context as the rollup reports it; opaque outside this module. */
export type GitHubCheckContext = CheckFields;

function toCheckContexts(
  nodes: ReadonlyArray<CheckContext | CheckContextWithoutRequired>,
): ReadonlyArray<GitHubCheckContext> {
  return nodes.map((check) =>
    check.__typename === "CheckRun"
      ? {
          ...check,
          workflowName: check.checkSuite.workflowRun?.workflow.name ?? null,
          workflowRun: check.checkSuite.workflowRun,
          checkSuiteStatus: check.checkSuite.status,
        }
      : check,
  );
}

export function toPullRequestCheckContextsPage(
  result:
    | PullRequestCheckContexts.Result
    | PullRequestCheckContextsWithoutRequired.Result
    | PullRequestCore.Result
    | PullRequestCoreWithoutRequired.Result,
): {
  readonly headSha: string;
  readonly contexts: ReadonlyArray<GitHubCheckContext>;
  /** GitHub's own rollup over every context of the head, which the page read cannot all reach. */
  readonly rollupState: string | null;
  readonly hasNextPage: boolean;
  readonly nextCursor: string | null;
} | null {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  const rollup = nodesOf(pr.commits)[0]?.commit.statusCheckRollup;
  const contexts = rollup?.contexts;
  return {
    headSha: pr.headRefOid,
    contexts: toCheckContexts(nodesOf(contexts)),
    rollupState: trimmed(rollup?.state),
    hasNextPage: contexts?.pageInfo.hasNextPage === true,
    nextCursor: nextCursorOf(contexts?.pageInfo),
  };
}

/** The state and checks of the head, from every context read of it. */
export function toPullRequestChecksRead(
  result: PullRequestCheckContexts.Result | PullRequestCheckContextsWithoutRequired.Result,
  contexts: ReadonlyArray<GitHubCheckContext>,
  options: { readonly truncated: boolean; readonly rollupState: string | null },
): GitHubPullRequestChecksRead | null {
  const pr = result.repository?.pullRequest;
  if (pr == null) return null;
  return {
    state: toState(pr),
    headSha: pr.headRefOid,
    headBranch: pr.headRefName,
    headRepositoryOwner: trimmed(pr.headRepositoryOwner?.login),
    isCrossRepository: pr.isCrossRepository,
    checks: pullRequestChecksFromContexts(contexts, options).checks,
    workflowRuns: toHeadWorkflowRuns(result),
  };
}

export function pullRequestChecksFromContexts(
  contexts: ReadonlyArray<GitHubCheckContext>,
  options: boolean | { readonly truncated?: boolean; readonly rollupState?: string | null } = false,
): {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly checksState: PullRequestChecksState | null;
  readonly checksTruncated: boolean;
  readonly checksInProgress?: boolean;
  readonly supersededGateIds?: Readonly<Record<string, string>>;
} {
  const summary = summarizeChecks(
    contexts,
    typeof options === "boolean" ? options : (options.truncated ?? false),
    typeof options === "boolean" ? undefined : options.rollupState,
  );
  return {
    checks: summary.checks,
    checksState: summary.checksState,
    checksTruncated: summary.checksTruncated,
    ...(summary.checksInProgress ? { checksInProgress: true } : {}),
    ...(Object.keys(summary.supersededGateIds).length > 0
      ? { supersededGateIds: summary.supersededGateIds }
      : {}),
  };
}

export interface GitHubReviewThreadComments {
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly dismissalsByReviewId: ReadonlyMap<string, string>;
  readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
  readonly commentCount: number;
  readonly truncated: boolean;
  readonly reviewThreadsTruncated: boolean;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly botLogins: ReadonlySet<string>;
  readonly viewer: { readonly canUpdate: boolean; readonly didAuthor: boolean };
}

export interface GitHubReviewThreadEntry {
  readonly thread: PullRequestReviewThread;
  readonly commentCount: number;
  readonly nextCommentCursor: string | null;
}

export interface GitHubReviewThreadPage {
  readonly threads: ReadonlyArray<GitHubReviewThreadEntry>;
  readonly nextCursor: string | null;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly botLogins: ReadonlySet<string>;
  readonly viewer: { readonly canUpdate: boolean; readonly didAuthor: boolean };
  readonly dismissalsByReviewId: ReadonlyMap<string, string>;
}

export function reviewThreadConversation(
  threads: ReadonlyArray<PullRequestReviewThread>,
): ReadonlyArray<PullRequestComment> {
  return threads.flatMap((thread) =>
    thread.comments.map((comment): PullRequestComment => ({
      id: comment.id,
      kind: "review-comment",
      author: comment.author,
      body: comment.body,
      createdAt: comment.createdAt,
      editedAt: comment.editedAt ?? null,
      url: comment.url,
      path: thread.path,
      reviewState: null,
    })),
  );
}

function toDismissalEntries(
  connection: ReviewThreadsPullRequest["reviewDismissals"],
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const node of nodesOf(connection)) {
    if (!("dismissalMessage" in node)) continue;
    const reviewId = trimmed(node.review?.id);
    const message = trimmed(node.dismissalMessage);
    if (reviewId !== null && message !== null) entries.set(reviewId, message);
  }
  return entries;
}

function toThreadComment(comment: ThreadComment): PullRequestThreadComment {
  const reviewUrl = trimmed(comment.pullRequestReview?.url);
  return {
    id: comment.id,
    author: toActor(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    editedAt: comment.lastEditedAt,
    url: trimmed(comment.url),
    ...(reviewUrl === null ? {} : { reviewUrl }),
  };
}

type ReviewThreadsPullRequest = NonNullable<
  NonNullable<ReviewThreads.Result["repository"]>["pullRequest"]
>;

/** A page of threads and the people commenting on them, whichever query carried it. */
function toReviewThreadEntries(threads: ReviewThreadPage) {
  const threadNodes = nodesOf(threads);
  const entries = threadNodes.flatMap((thread): ReadonlyArray<GitHubReviewThreadEntry> => {
    const path = trimmed(thread.path);
    const id = trimmed(thread.id);
    const loaded = nodesOf(thread.comments);
    // Hidden comments are left out, as in `toComments`; a thread with none left is dropped.
    const comments = loaded.filter((comment) => !comment.isMinimized);
    if (path === null || id === null || comments.length === 0) return [];
    return [
      {
        thread: {
          id,
          path,
          // Outdated threads lose their diff line; list them without a line anchor.
          line: thread.line !== null && thread.line > 0 ? thread.line : null,
          side: thread.diffSide.toUpperCase() === "LEFT" ? "left" : "right",
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          comments: comments.map(toThreadComment),
        },
        commentCount: thread.comments.totalCount - (loaded.length - comments.length),
        nextCommentCursor: nextCursorOf(thread.comments.pageInfo),
      },
    ];
  });
  return {
    entries,
    nextCursor: nextCursorOf(threads.pageInfo),
    authors: threadNodes.flatMap((thread) =>
      nodesOf(thread.comments).map((comment) => comment.author),
    ),
  };
}

function collectBotLogins(raws: ReadonlyArray<ActorFields | null | undefined>) {
  const botLogins = new Set<string>();
  for (const raw of raws) {
    const login = trimmed(raw?.login);
    if (login !== null && toActor(raw)?.isBot) botLogins.add(login);
  }
  return botLogins;
}

export function toLaterReviewThreadPage(
  result: ReviewThreadPages.Result,
): Pick<GitHubReviewThreadPage, "threads" | "nextCursor" | "botLogins"> | null {
  const threads = result.repository?.pullRequest?.reviewThreads;
  if (threads === undefined) return null;
  const { entries, nextCursor, authors } = toReviewThreadEntries(threads);
  return { threads: entries, nextCursor, botLogins: collectBotLogins(authors) };
}

export function toReviewThreadPage(result: ReviewThreads.Result): GitHubReviewThreadPage | null {
  const pullRequest = result.repository?.pullRequest;
  if (pullRequest == null) return null;
  const page = toReviewThreadEntries(pullRequest.reviewThreads);
  const requestedReviewers = nodesOf(pullRequest.reviewRequests).map(
    (node): ActorFields | null => node.requestedReviewer,
  );
  // Someone whose review was hidden is not listed as a reviewer.
  const latestReviews = nodesOf(pullRequest.latestReviews).filter((node) => !node.isMinimized);
  const botLogins = collectBotLogins([
    pullRequest.author,
    ...requestedReviewers,
    ...latestReviews.map((node) => node.author),
    ...page.authors,
  ]);
  const reviewers = new Map<string, PullRequestActor>();
  for (const raw of [...requestedReviewers, ...latestReviews.map((node) => node.author)]) {
    const actor = toActor(raw) ?? toRequestedTeam(raw);
    if (actor !== null && !reviewers.has(actor.login)) reviewers.set(actor.login, actor);
  }
  return {
    threads: page.entries,
    nextCursor: page.nextCursor,
    reviewers: [...reviewers.values()],
    botLogins,
    viewer: toPullRequestViewerFields(pullRequest),
    dismissalsByReviewId: toDismissalEntries(pullRequest.reviewDismissals),
  };
}

export function toReviewThreadCommentsPage(result: ReviewThreadComments.Result): {
  readonly belongsToPullRequest: boolean;
  readonly comments: ReadonlyArray<PullRequestThreadComment>;
  readonly hiddenCount: number;
  readonly nextCursor: string | null;
} {
  const thread = result.node?.__typename === "PullRequestReviewThread" ? result.node : null;
  const pullRequestId = result.repository?.pullRequest?.id;
  const loaded = nodesOf(thread?.comments);
  const comments = loaded.filter((comment) => !comment.isMinimized);
  return {
    belongsToPullRequest: pullRequestId !== undefined && pullRequestId === thread?.pullRequest.id,
    comments: comments.map(toThreadComment),
    hiddenCount: loaded.length - comments.length,
    nextCursor: nextCursorOf(thread?.comments.pageInfo),
  };
}

export interface GitHubRepositoryAccess {
  readonly mergeCapabilities: PullRequestMergeCapabilities;
  readonly autoMergeAllowed: boolean;
  readonly canWrite: boolean;
}

/** States in which `gh pr merge --auto` merges at once instead of arming auto-merge. */
export const IMMEDIATELY_MERGEABLE: ReadonlySet<string> = new Set([
  "CLEAN",
  "HAS_HOOKS",
  "UNSTABLE",
]);

/**
 * GitHub answers null only to a GitHub App installation, and no API says what an installation
 * may do, so null is granted and GitHub refuses whatever the app was not given.
 */
export function toCanWrite(viewerPermission: string | null | undefined): boolean {
  if (viewerPermission === null) return true;
  switch (viewerPermission?.trim().toUpperCase()) {
    case "ADMIN":
    case "MAINTAIN":
    case "WRITE":
      return true;
    default:
      return false;
  }
}

function toCanTriage(viewerPermission: string | null | undefined): boolean {
  return viewerPermission?.trim().toUpperCase() === "TRIAGE" || toCanWrite(viewerPermission);
}

export interface GitHubBaseComparison {
  readonly behindBy: number | null;
  readonly viewerCanUpdate: boolean;
}

const ReviewerRequestSchema = Schema.Struct({
  reviewers: Schema.Array(Schema.String),
  team_reviewers: Schema.Array(Schema.String),
});

export function buildReviewerRequest(
  reviewers: ReadonlyArray<{ readonly id: string; readonly kind: PullRequestReviewerKind }>,
): typeof ReviewerRequestSchema.Type {
  return {
    reviewers: reviewers.flatMap((reviewer) => (reviewer.kind === "user" ? [reviewer.id] : [])),
    team_reviewers: reviewers.flatMap((reviewer) =>
      reviewer.kind === "team" ? [reviewer.id] : [],
    ),
  };
}

/** Quote user text so GitHub cannot interpret it as qualifiers that widen the listing. */
export function searchPhrase(query: string): string {
  return `"${query.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function buildLabelRequest(labels: ReadonlyArray<string>): {
  readonly labels: ReadonlyArray<string>;
} {
  return { labels };
}

export interface GitHubViewerAccess {
  readonly canWrite: boolean;
  readonly canDeleteBranch?: boolean;
  readonly canTriage: boolean;
  readonly canUpdate: boolean;
  readonly didAuthor: boolean;
  /** Permitted and update needed; false also covers current branches. Absent if unread. */
  readonly canUpdateBranch?: boolean;
  /** The head this access was read with. */
  readonly headSha?: string | null | undefined;
  /** Detail-only readiness; omitted by the lightweight action permission read. */
  readonly canMergeNow?: boolean;
}

export function toViewerPermissions(
  result: ViewerPermissions.Result,
): (GitHubViewerAccess & GitHubRepositoryAccess) | null {
  const repository = result.repository;
  if (repository == null) return null;
  return {
    mergeCapabilities: {
      merge: repository.mergeCommitAllowed,
      squash: repository.squashMergeAllowed,
      rebase: repository.rebaseMergeAllowed,
    },
    autoMergeAllowed: repository.autoMergeAllowed,
    canWrite: toCanWrite(repository.viewerPermission),
    canDeleteBranch: toCanWrite(repository.pullRequest?.headRepository?.viewerPermission),
    canTriage: toCanTriage(repository.viewerPermission),
    headSha: repository.pullRequest?.headRefOid,
    ...toPullRequestViewerFields(repository.pullRequest),
  };
}

export interface GitHubPullRequestFilesPatch {
  readonly patch: string;
  readonly truncated: boolean;
  readonly rawCount: number;
  readonly omittedFileStats: ReadonlyArray<PullRequestOmittedFileStat>;
}

/** The files API omits diff --git headers; assemble them for unified-patch viewers. */
export function decodePullRequestFilesJson(
  raw: string,
): Result.Result<GitHubPullRequestFilesPatch, DecodeFailure> {
  return Result.map(decodeUnknownList(raw), toFilesPatch);
}

function toFilesPatch(entries: ReadonlyArray<unknown>): GitHubPullRequestFilesPatch {
  const sections: string[] = [];
  const omittedFileStats: PullRequestOmittedFileStat[] = [];
  let truncated = false;
  for (const entry of entries) {
    const file = decodeFileEntry(entry);
    if (Exit.isFailure(file)) continue;
    const value = file.value;
    const hunks = value.patch ?? "";
    const status = value.status?.trim().toLowerCase();
    if (hunks.length === 0) {
      // Hunkless renames are complete; omitted binary changes leave a patch gap. GitHub's
      // larger file pages also drop a modified file's patch and report it as 0/0.
      const additions = value.additions ?? 0;
      const deletions = value.deletions ?? 0;
      if (additions + deletions > 0 || status === "modified") {
        truncated = true;
        omittedFileStats.push({ path: value.filename, additions, deletions });
      }
    }
    const oldPath =
      status === "renamed" ? value.previous_filename || value.filename : value.filename;
    const header = [
      `diff --git ${quoteGitPatchPath(`a/${oldPath}`)} ${quoteGitPatchPath(`b/${value.filename}`)}`,
      ...(status === "added" ? ["new file mode 100644"] : []),
      ...(status === "removed" ? ["deleted file mode 100644"] : []),
      ...(status === "renamed"
        ? [
            // The files API has no similarity score; Pierre needs this header to keep the rename.
            `similarity index ${hunks.length > 0 || (value.additions ?? 0) + (value.deletions ?? 0) > 0 ? 0 : 100}%`,
            `rename from ${quoteGitPatchPath(oldPath)}`,
            `rename to ${quoteGitPatchPath(value.filename)}`,
          ]
        : []),
      `--- ${status === "added" ? "/dev/null" : quoteGitPatchPath(`a/${oldPath}`)}`,
      `+++ ${status === "removed" ? "/dev/null" : quoteGitPatchPath(`b/${value.filename}`)}`,
    ].join("\n");
    sections.push(hunks.length === 0 ? `${header}\n` : `${header}\n${hunks.replace(/\n?$/, "\n")}`);
  }
  return {
    patch: sections.join(""),
    truncated,
    rawCount: entries.length,
    omittedFileStats,
  };
}

const RawStackPullRequestSchema = Schema.Struct({
  title: Schema.optional(Schema.String),
  draft: Schema.optional(Schema.Boolean),
  number: Schema.Int,
  head: Schema.Struct({ ref: Schema.String, sha: Schema.optional(Schema.String) }),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const RawStackSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.Int, Schema.String]))),
  number: Schema.Int,
  node_id: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.String,
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  base: Schema.Union([Schema.String, Schema.Struct({ ref: Schema.String })]),
  pull_requests: Schema.Array(RawStackPullRequestSchema),
});

const decodeStacks = decodeJsonResult(Schema.Array(RawStackSchema));

export interface GitHubPullRequestStackLayer {
  readonly title?: string;
  readonly isDraft?: boolean;
  readonly headSha?: string;
  readonly number: number;
  readonly headBranch: string;
  readonly state: PullRequestState;
}

export interface GitHubPullRequestStack {
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly base: string;
  readonly layers: ReadonlyArray<GitHubPullRequestStackLayer>;
}

export function decodePullRequestStacksJson(
  raw: string,
): Result.Result<GitHubPullRequestStack | null, DecodeFailure> {
  const decoded = decodeStacks(raw);
  if (!Result.isSuccess(decoded)) return Result.fail(decoded.failure);
  const stack = decoded.success[0];
  if (stack === undefined) return Result.succeed(null);
  return Result.succeed({
    id: stack.id == null ? (trimmed(stack.node_id) ?? String(stack.number)) : String(stack.id),
    number: stack.number,
    url: trimmed(stack.html_url) ?? stack.url,
    base: typeof stack.base === "string" ? stack.base : stack.base.ref,
    layers: stack.pull_requests.map((pullRequest) => ({
      ...(pullRequest.title === undefined ? {} : { title: pullRequest.title }),
      ...(pullRequest.draft === undefined ? {} : { isDraft: pullRequest.draft }),
      ...(pullRequest.head.sha === undefined ? {} : { headSha: pullRequest.head.sha }),
      number: pullRequest.number,
      headBranch: pullRequest.head.ref,
      state: toState({ state: pullRequest.state, mergedAt: pullRequest.merged_at }),
    })),
  });
}

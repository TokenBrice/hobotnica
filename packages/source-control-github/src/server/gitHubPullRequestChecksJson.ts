import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
} from "@hobotnica/contracts";
import { decodeJsonResult } from "@hobotnica/shared/schemaJson";
import {
  dedupeChecks,
  resolveCheckEntries,
  rollupCheckStatuses,
  type CheckEntry,
} from "@hobotnica/source-control-core/server/pullRequestChecks";
import { gitHubActionsJobId } from "@hobotnica/source-control-core/server/PullRequestProvider";
import { nextCursorOf, nodesOf, trimmed } from "./gitHubJsonHelpers.ts";
import type {
  CheckContext,
  CheckContextWithoutRequired,
  PullRequestCheckContexts,
  PullRequestCheckContextsWithoutRequired,
  PullRequestCore,
  PullRequestCoreWithoutRequired,
} from "./pullRequestReads.graphql.ts";

/** Run numbers count up per workflow file, whatever its name; database ids exceed int32. */
interface WorkflowRunFields {
  readonly event: string;
  readonly runNumber: number;
  readonly workflow: { readonly id: string };
}

/** Check runs use status/conclusion; commit statuses use a single state. */
export interface CheckFields {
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

export interface GitHubWorkflowRunApproval {
  readonly pullRequestNumbers: ReadonlyArray<number>;
  readonly id: number;
  readonly name: string;
  readonly url: string | null;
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
export function rollupChecksState(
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

export function summarizeChecks(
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
const decodeWorkflowRuns = decodeJsonResult(RawWorkflowRunsSchema);

type DecodeFailure = Cause.Cause<Schema.SchemaError>;

export function rollupStates(commits: {
  readonly nodes: ReadonlyArray<{
    readonly commit: { readonly statusCheckRollup: { readonly state: string } | null };
  } | null> | null;
}): ReadonlyArray<CheckFields> {
  return nodesOf(commits).flatMap((commitNode) => {
    const state = trimmed(commitNode.commit.statusCheckRollup?.state);
    return state === null ? [] : [{ state }];
  });
}

export interface GitHubHeadWorkflowRuns {
  readonly awaitingApproval: boolean;
  readonly unfinished: ReadonlyArray<GitHubWorkflowRunApproval>;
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

/** A check context as the rollup reports it; opaque outside this module. */
export type GitHubCheckContext = CheckFields;

export function toCheckContexts(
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

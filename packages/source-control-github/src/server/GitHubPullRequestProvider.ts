import { SourceControlProviderKind } from "@hobotnica/contracts";
import { removeAgentCredits } from "@hobotnica/source-control-core/server/mergeMessage";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestCheck,
  PullRequestViewerPermissions,
} from "@hobotnica/contracts";

import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import { gitHubFailure, MISSING_CREDENTIAL } from "./gitHubFailures.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import type { GitHubPullRequestApiError } from "./gitHubPullRequestApiErrors.ts";
import {
  PullRequestProviderError,
  type PullRequestProviderFailure,
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
} from "@hobotnica/source-control-core/server/PullRequestProvider";
import type { GitHubCredentialSource } from "./GitHubCredentials.ts";
import { workflowRunIdOf } from "./gitHubPullRequestJson.ts";
import type {
  GitHubPullRequestChecksRead,
  GitHubRepositoryAccess,
  GitHubReviewThreadComments,
  GitHubViewerAccess,
  GitHubWorkflowRunApproval,
} from "./gitHubPullRequestJson.ts";
import { definition } from "../shared/definition.ts";

/**
 * `review-requested:<viewer>` search rows include the viewer's team requests, which name no login,
 * so record the viewer as requested. Search rows only: the listing fallback cannot tell whether the
 * viewer belongs to a requested team.
 */
function withViewerRequested<T extends { readonly reviewRequestLogins: ReadonlyArray<string> }>(
  item: T,
  input: { readonly involvement: string; readonly viewer: string },
): T {
  const viewer = input.viewer.toLowerCase();
  return input.involvement === "reviewing" &&
    !item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer)
    ? { ...item, reviewRequestLogins: [...item.reviewRequestLogins, input.viewer] }
    : item;
}

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  mentions: true,
  referenceSigils: ["#"],
  viewedFiles: "host",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true },
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  stacks: true,
  stackActions: true,
  stackAutoMerge: true,
  labels: true,
  // Statuses and check runs land on the head commit itself and are read whole, so an empty list
  // after a push is CI that never started rather than a read that saw nothing.
  checksAlwaysReport: true,
  withheldFileDiff: true,
};

const UNAVAILABLE_REQUIREMENT = {
  missing: MISSING_CREDENTIAL,
  unauthenticated:
    "GitHub has no working credential for this host. Check sourceControlHosts.github in userdata/settings.json (Settings → General → System), or the server's GH_TOKEN or `gh auth login`.",
};

/**
 * Asking somebody else for a review needs write access, which is the one thing here an author
 * cannot do on their own pull request: GitHub shows an outside contributor the reviewer control
 * and refuses the request behind it.
 */
export function gitHubViewerPermissions(
  access: GitHubViewerAccess & Pick<GitHubRepositoryAccess, "autoMergeAllowed">,
): PullRequestViewerPermissions {
  return {
    ...(access.canWrite ? { stackRebase: true } : {}),
    actions: [
      ...(access.canDeleteBranch === true ? (["delete-branch"] as const) : []),
      // Keep disabling available if the repository has since turned auto-merge off.
      ...(access.canWrite
        ? ([
            "merge",
            ...(access.autoMergeAllowed && access.canMergeNow !== true
              ? (["enable-auto-merge"] as const)
              : []),
            "disable-auto-merge",
            "revert",
            "approve-workflows",
          ] as const)
        : []),
      ...(access.canUpdate ? (["ready", "draft", "close", "reopen"] as const) : []),
      ...(access.canUpdateBranch === true ? (["update-branch"] as const) : []),
    ],
    comment: true,
    resolve: access.canWrite || access.didAuthor,
    // Authors may comment on their own PRs, but GitHub rejects their approvals and change requests.
    verdicts: access.didAuthor ? (["comment"] as const) : CAPABILITIES.review.verdicts,
    requestReviewers: access.canWrite,
    ...(access.canUpdateBranch === true ? { updateMethods: CAPABILITIES.updateMethods } : {}),
    labels: access.canTriage,
  };
}

function gitHubProviderFailure(error: GitHubPullRequestApiError): PullRequestProviderFailure {
  switch (error._tag) {
    case "GitHubCliMissingError":
    case "GitHubNotSignedInError":
    case "GitHubHostDisabledError":
    case "SettingsSecretUnresolvedError": {
      const { detail: _detail, ...failure } = gitHubFailure(error);
      return failure;
    }
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return {
        reason: "rate-limited",
        rateLimitResource: error.resource,
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      };
    case "GitHubApiAuthenticationError":
      return { reason: "unauthenticated", accessHint: error.message };
    case "GitHubApiResponseError":
      return {
        reason:
          error.status === 403 ||
          (error.githubErrorTypes?.includes("FORBIDDEN") &&
            error.githubErrorTypes.every((type) => type === "FORBIDDEN" || type === "NOT_FOUND"))
            ? "forbidden"
            : "failed",
      };
    case "GitHubApiNotFoundError":
      return error.credential === undefined || error.credential === "app"
        ? { reason: "not-found" }
        : { reason: "not-found", accessHint: REPOSITORY_ACCESS_HINTS[error.credential] };
    default:
      return { reason: "failed" };
  }
}

const REPOSITORY_ACCESS_HINTS: Record<Exclude<GitHubCredentialSource, "app">, string> = {
  settings:
    "Your saved GitHub token can't see it. Give it access, or change it under sourceControlHosts.github in userdata/settings.json (Settings → General → System).",
  env: "The server's environment token can't see it. Give it access, or unset it.",
  gh: "Your gh login can't see it. Give it access, or save a token under sourceControlHosts.github in userdata/settings.json (Settings → General → System).",
};

const isRateLimited = Schema.is(
  Schema.Union([
    GitHubRequestPolicy.GitHubApiRateLimitError,
    SourceControlRateLimit.SourceControlRateLimitPausedError,
  ]),
);

/** Some reads wrap the host's answer in a read error, which would hide why it failed. */
const hostCauseOf = (error: GitHubPullRequestApiError): unknown =>
  error._tag === "GitHubPullRequestReadError" ? error.cause : error;

/** Also marked truncated, so readers that only know that flag do not count zero threads. */
const UNAVAILABLE_THREADS: GitHubReviewThreadComments & { readonly unavailable: boolean } = {
  comments: [],
  dismissalsByReviewId: new Map(),
  reviewThreads: [],
  commentCount: 0,
  truncated: true,
  reviewThreadsTruncated: true,
  reviewers: [],
  botLogins: new Set(),
  viewer: { canUpdate: false, didAuthor: false },
  unavailable: true,
};

const isGitHubNotFound = Schema.is(GitHubRequestPolicy.GitHubApiNotFoundError);
const isGitHubResponseError = Schema.is(GitHubRequestPolicy.GitHubApiResponseError);

function withAvatar(
  actor: PullRequestActor | null,
  host: string,
  botLogins?: ReadonlySet<string>,
): PullRequestActor | null {
  if (actor === null) return actor;
  if (botLogins?.has(actor.login)) actor = { ...actor, isBot: true };
  if (actor.avatarUrl !== null) return actor;
  const avatarUrl = loginAvatarUrl(actor.login, host);
  return avatarUrl === null ? actor : { ...actor, avatarUrl };
}

/**
 * GitHub refuses or lacks the Actions API for this credential, as with a token without Actions
 * access or a server with Actions off. Asking again cannot help, so the commit's own check runs
 * and statuses stand alone instead of behind a placeholder that never clears.
 */
const isActionsDenied = (error: unknown): boolean =>
  isGitHubNotFound(error) || (isGitHubResponseError(error) && error.status === 403);

function withWorkflowApprovals(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubWorkflowRunApproval>,
  unavailable: boolean,
): ReadonlyArray<PullRequestCheck> {
  const representedRunIds = new Set<number>();
  for (const check of checks) {
    if (check.status !== "action-required" || check.url === null) continue;
    const id = workflowRunIdOf(check.url);
    if (id !== null) representedRunIds.add(Number(id));
  }
  const approvalChecks = runs
    .filter((run) => !representedRunIds.has(run.id))
    .map((run): PullRequestCheck => ({
      name: run.name,
      status: "action-required",
      description: "A maintainer must approve this workflow before it can run.",
      url: run.url,
    }));
  return [
    ...checks,
    ...approvalChecks,
    ...(unavailable
      ? [
          {
            name: "Workflow approval status",
            status: "action-required" as const,
            description: "GitHub could not determine whether workflows are awaiting approval.",
            url: null,
            placeholder: true,
          },
        ]
      : []),
  ];
}

// GitHub adds a run's check runs only as its jobs start, so a queued run can have none yet.
function withUnfinishedWorkflowRuns(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubWorkflowRunApproval> | null,
): ReadonlyArray<PullRequestCheck> {
  if (runs === null)
    return [
      ...checks,
      {
        name: "Workflow run status",
        status: "pending",
        description: "GitHub could not list all unfinished workflows.",
        url: null,
        placeholder: true,
      },
    ];
  const runningRunIds = new Set<number>();
  for (const check of checks) {
    if (check.status !== "pending" && check.status !== "action-required") continue;
    const id = workflowRunIdOf(check.url);
    if (id !== null) runningRunIds.add(Number(id));
  }
  return [
    ...checks,
    ...runs
      .filter((run) => !runningRunIds.has(run.id))
      .map((run): PullRequestCheck => ({
        name: run.name,
        status: "pending",
        description: "This workflow run has not finished.",
        url: run.url,
        // A run awaiting its jobs, not a job of its own: it holds the thread but is no real job.
        synthetic: true,
      })),
  ];
}

/** App logins have no profile page; guessed avatar URLs 404. */
export function loginAvatarUrl(login: string, host: string): string | null {
  return /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(login) ? `https://${host}/${login}.png?size=80` : null;
}

const rendersEmpty = (body: string): boolean =>
  body.replace(/<!--[\s\S]*?-->/g, "").trim().length === 0;

export const make = Effect.gen(function* () {
  const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

  const fail = (operation: string) => (error: GitHubPullRequestApiError) =>
    new PullRequestProviderError({
      provider: SourceControlProviderKind.make("github"),
      operation,
      ...gitHubProviderFailure(error),
      detail: error.message,
      cause: error,
    });

  const noRuns: ReadonlyArray<GitHubWorkflowRunApproval> = [];

  // Tracks scopes invalidated via `forgetChangeRequestReads` so the next checks read for each
  // invalidated PR bypasses `cli.revalidateChecks` (ETag/conditional cache) and fetches fresh.
  const FORGOTTEN_SCOPE_CAPACITY = 512;
  let forgetVersion = 0;
  let forgetAllVersion = 0;
  const forgottenRepoVersions = new Map<string, number>();
  const forgottenPrVersions = new Map<string, number>();
  const refreshedPrVersions = new Map<string, number>();
  const recordBoundedVersion = (map: Map<string, number>, key: string, version: number) => {
    map.delete(key);
    if (map.size >= FORGOTTEN_SCOPE_CAPACITY) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, version);
  };
  const requiredForgetVersion = (repository: string, number: number): number => {
    const repo = repository.toLowerCase();
    return Math.max(
      forgetAllVersion,
      forgottenRepoVersions.get(repo) ?? 0,
      forgottenPrVersions.get(`${repo}#${number}`) ?? 0,
    );
  };

  type NumberedRef = ProviderRepositoryRef & { readonly number: number };

  const readApprovals = (
    input: NumberedRef,
    pullRequest: GitHubPullRequestChecksRead,
  ): Effect.Effect<
    {
      readonly runs: ReadonlyArray<GitHubWorkflowRunApproval>;
      readonly state: "read" | "denied" | "unknown";
    },
    GitHubPullRequestApiError
  > => {
    if (pullRequest.state !== "open" || pullRequest.workflowRuns?.awaitingApproval === false)
      return Effect.succeed({ runs: noRuns, state: "read" });
    if (pullRequest.headSha == null || pullRequest.headRepositoryOwner == null)
      return Effect.succeed({ runs: noRuns, state: "unknown" });
    return cli
      .listWorkflowRunsRequiringApproval({
        ...input,
        headSha: pullRequest.headSha,
        headBranch: pullRequest.headBranch,
        headRepositoryOwner: pullRequest.headRepositoryOwner,
        isCrossRepository: pullRequest.isCrossRepository === true,
      })
      .pipe(
        Effect.map((runs) => ({ runs, state: "read" as const })),
        Effect.catch((error) => {
          const cause = hostCauseOf(error);
          return isRateLimited(cause)
            ? Effect.fail(cause)
            : Effect.succeed({
                runs: noRuns,
                state: isActionsDenied(cause) ? ("denied" as const) : ("unknown" as const),
              });
        }),
      );
  };

  /** Null when GitHub could not list them all. */
  const readUnfinishedRuns = (
    input: NumberedRef,
    pullRequest: GitHubPullRequestChecksRead,
  ): Effect.Effect<ReadonlyArray<GitHubWorkflowRunApproval> | null, GitHubPullRequestApiError> => {
    if (pullRequest.state !== "open" || pullRequest.headSha == null) return Effect.succeed(noRuns);
    if (pullRequest.workflowRuns !== undefined)
      return Effect.succeed(pullRequest.workflowRuns.unfinished);
    return cli.listUnfinishedWorkflowRuns({ ...input, headSha: pullRequest.headSha }).pipe(
      Effect.catch((error) => {
        const cause = hostCauseOf(error);
        return isRateLimited(cause)
          ? Effect.fail(cause)
          : Effect.succeed(isActionsDenied(cause) ? noRuns : null);
      }),
    );
  };

  const withWorkflowRuns = Effect.fn("GitHubPullRequestProvider.withWorkflowRuns")(function* <
    A extends GitHubPullRequestChecksRead,
  >(input: NumberedRef, pullRequest: A) {
    const [approvals, unfinishedRuns] = yield* Effect.zip(
      readApprovals(input, pullRequest),
      readUnfinishedRuns(input, pullRequest),
      { concurrent: true },
    );
    const { workflowRuns: _workflowRuns, ...read } = pullRequest;
    return {
      ...read,
      checks: withWorkflowApprovals(
        withUnfinishedWorkflowRuns(pullRequest.checks, unfinishedRuns),
        approvals.runs,
        approvals.state === "unknown",
      ),
      ...(approvals.state === "read" ? { workflowApprovalsRequired: approvals.runs.length } : {}),
    };
  });

  const provider: PullRequestProviderApi = {
    kind: SourceControlProviderKind.make("github"),
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    readsPublicHostWithoutCheckout: true,
    batchesReads: true,
    mergeMessageRewrite: removeAgentCredits,
    withVerifiedCredential: (input, use) =>
      cli
        .withVerifiedCredential(input, (identity) => use(identity).pipe(Effect.result))
        .pipe(Effect.mapError(fail("routeIdentity")), Effect.flatMap(Effect.fromResult)),

    getViewer: (input) =>
      cli
        .getViewerLogin({ cwd: input.cwd, host: input.host ?? "github.com" })
        .pipe(Effect.mapError(fail("getViewer"))),

    listChangeRequests: (input) =>
      cli
        .listPullRequests({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          state: input.state,
          involvement: input.involvement,
          viewer: input.viewer,
          limit: input.limit,
          query: input.query,
          brief: input.brief,
          cursor: input.cursor,
        })
        .pipe(
          Effect.mapError(fail("listChangeRequests")),
          Effect.map((page) => ({
            ...page,
            items: page.items.map((item) => ({
              ...(page.continues ? withViewerRequested(item, input) : item),
              author: withAvatar(item.author, input.host),
            })),
          })),
        ),

    getChangeRequestSummary: (input) =>
      cli.getPullRequestSummary(input).pipe(
        Effect.map((summary) => ({
          ...summary,
          ...(summary.author === undefined
            ? {}
            : { author: withAvatar(summary.author, input.host) }),
        })),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequestStack: (input) =>
      cli.getPullRequestStack(input).pipe(Effect.mapError(fail("getChangeRequestStack"))),

    getChangeRequestWatchFingerprint: (input) =>
      cli
        .getPullRequestWatchFingerprint(input)
        .pipe(Effect.mapError(fail("getChangeRequestWatchFingerprint"))),

    changeRequestEvents: (input) => cli.pullRequestEvents(input),

    forgetChangeRequestReads: (scope) =>
      Effect.sync(() => {
        const next = ++forgetVersion;
        if (scope === undefined) {
          forgetAllVersion = next;
          forgottenRepoVersions.clear();
          forgottenPrVersions.clear();
          return;
        }
        const repo = scope.repository.toLowerCase();
        if (scope.number === undefined) {
          recordBoundedVersion(forgottenRepoVersions, repo, next);
          for (const key of forgottenPrVersions.keys()) {
            if (key.startsWith(`${repo}#`)) forgottenPrVersions.delete(key);
          }
          return;
        }
        recordBoundedVersion(forgottenPrVersions, `${repo}#${scope.number}`, next);
      }),

    getChangeRequestChecks: (input) => {
      const readFresh = cli
        .getPullRequestChecks(input)
        .pipe(Effect.flatMap((pullRequest) => withWorkflowRuns(input, pullRequest)));
      return Effect.suspend(() => {
        const prKey = `${input.repository.toLowerCase()}#${input.number}`;
        const required = requiredForgetVersion(input.repository, input.number);
        const bypass = (refreshedPrVersions.get(prKey) ?? 0) < required;
        return bypass
          ? readFresh.pipe(
              Effect.tap(() =>
                Effect.sync(() => recordBoundedVersion(refreshedPrVersions, prKey, required)),
              ),
            )
          : cli.revalidateChecks(input, readFresh);
      }).pipe(
        Effect.map(({ state, checks, workflowApprovalsRequired }) => ({
          state,
          checks,
          ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
        })),
        Effect.mapError(fail("getChangeRequestChecks")),
      );
    },

    getChangeRequest: (input) =>
      cli.getPullRequestDetail(input).pipe(
        Effect.flatMap((pullRequest) => withWorkflowRuns(input, pullRequest)),
        Effect.map((pullRequest): ProviderChangeRequestDetail => ({
          ...pullRequest,
          author: withAvatar(pullRequest.author, input.host),
          reviewers: [
            ...pullRequest.reviewRequestLogins.map((login) => ({
              login,
              name: null,
              avatarUrl: null,
            })),
            ...pullRequest.reviewRequestTeams,
          ],
          mergeCapabilities: pullRequest.viewerAccess.mergeCapabilities,
          viewerPermissions: {
            ...gitHubViewerPermissions({
              ...pullRequest.viewerAccess,
              canUpdateBranch: pullRequest.comparison?.viewerCanUpdate === true,
            }),
            maintainerEdits: pullRequest.canEditMaintainerEdits,
          },
          baseComparison:
            pullRequest.comparison === null || pullRequest.comparison.behindBy === null
              ? "unknown"
              : pullRequest.comparison.behindBy > 0
                ? "behind"
                : "up-to-date",
          ...(pullRequest.comparison?.behindBy == null
            ? {}
            : { behindBy: pullRequest.comparison.behindBy }),
        })),
        Effect.mapError(fail("getChangeRequest")),
      ),

    getChangeRequestActivity: (input) => {
      // The conversation stays readable without its threads. A rate limit still fails the whole
      // read, so callers learn when to retry.
      const threads = cli.listReviewThreadComments(input).pipe(
        Effect.map((read) => ({ ...read, unavailable: false })),
        Effect.catch((error) => {
          const cause = hostCauseOf(error);
          return isRateLimited(cause)
            ? Effect.fail(cause)
            : Effect.logWarning("GitHub review threads could not be read", {
                repository: input.repository,
                number: input.number,
                error,
              }).pipe(Effect.as(UNAVAILABLE_THREADS));
        }),
      );
      return Effect.all([cli.getPullRequestActivity(input), threads], { concurrency: 2 }).pipe(
        Effect.mapError(fail("getChangeRequestActivity")),
        Effect.map(([pullRequest, reviewThreads]): ProviderChangeRequestActivity => {
          const actor = (raw: PullRequestActor | null) =>
            withAvatar(raw, input.host, reviewThreads.botLogins);
          return {
            author: actor(pullRequest.author),
            ...(reviewThreads.unavailable ? {} : { reviewers: reviewThreads.reviewers }),
            comments: [...pullRequest.comments, ...reviewThreads.comments]
              .map((comment) => ({
                ...comment,
                // Dismissal reasons live on timeline events; HTML-only bot reviews need that fallback too.
                body:
                  comment.kind === "review" &&
                  comment.reviewState?.toUpperCase() === "DISMISSED" &&
                  rendersEmpty(comment.body)
                    ? (reviewThreads.dismissalsByReviewId.get(comment.id) ?? comment.body)
                    : comment.body,
                author: actor(comment.author),
                editedAt: comment.editedAt ?? null,
              }))
              .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
            commentCount: pullRequest.comments.length + reviewThreads.commentCount,
            commentsTruncated: pullRequest.truncated || reviewThreads.truncated,
            // Only certify tail-only gaps when all top-level comments and reviews were read.
            ...(pullRequest.truncated && !reviewThreads.reviewThreadsTruncated
              ? {}
              : { reviewThreadsTruncated: reviewThreads.reviewThreadsTruncated }),
            ...(reviewThreads.unavailable ? { reviewThreadsUnavailable: true } : {}),
            reviewThreads: reviewThreads.reviewThreads.map((thread) => ({
              ...thread,
              comments: thread.comments.map((comment) => ({
                ...comment,
                author: actor(comment.author),
              })),
            })),
          };
        }),
      );
    },

    getReviewThreadComments: (input) =>
      cli.getReviewThreadComments(input).pipe(Effect.mapError(fail("getReviewThreadComments"))),

    getViewerPermissions: (input) => {
      const lightAccess = cli
        .getViewerAccess({ ...input, allowReserve: true })
        .pipe(
          Effect.map((access) => ({ ...gitHubViewerPermissions(access), headSha: access.headSha })),
        );
      if (input.includeUpdateBranch === false) {
        return lightAccess.pipe(Effect.mapError(fail("getViewerPermissions")));
      }
      return cli.getPullRequestDetail(input).pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
        Effect.map((pullRequest) => ({
          ...gitHubViewerPermissions({
            ...pullRequest.viewerAccess,
            canUpdateBranch:
              pullRequest.state === "open" && pullRequest.comparison?.viewerCanUpdate === true,
          }),
          headSha: pullRequest.headSha,
        })),
        Effect.catchIf(
          (error) =>
            error._tag !== "GitHubApiRateLimitError" &&
            error._tag !== "SourceControlRateLimitPausedError",
          () => lightAccess,
        ),
        Effect.mapError(fail("getViewerPermissions")),
      );
    },

    getDiff: (input) => cli.getPullRequestDiff(input).pipe(Effect.mapError(fail("getDiff"))),

    setReviewerRequest: (input) =>
      cli
        .setReviewerRequest({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          reviewers: input.reviewers,
          requested: input.requested,
        })
        .pipe(Effect.mapError(fail("setReviewerRequest"))),

    setLabels: (input) =>
      cli
        .setLabels({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          labels: input.labels,
          applied: input.applied,
        })
        .pipe(Effect.mapError(fail("setLabels"))),

    runAction: (input) =>
      cli
        .runPullRequestAction({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          action: input.action,
          ...(input.removeAgentCreditsOnMerge === true ? { removeAgentCreditsOnMerge: true } : {}),
          ...(input.stackNumber === undefined ? {} : { stackNumber: input.stackNumber }),
          ...(input.expectedStackHeads === undefined
            ? {}
            : { expectedStackHeads: input.expectedStackHeads }),
          ...(input.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: input.expectedHeadSha }),
          ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
          ...(input.updateMethod === undefined ? {} : { updateMethod: input.updateMethod }),
        })
        .pipe(Effect.mapError(fail("runAction"))),

    getCheckLogs: (input) => cli.readCheckLogs(input).pipe(Effect.mapError(fail("getCheckLogs"))),
    rerunChecks: (input) => cli.rerunChecks(input).pipe(Effect.mapError(fail("rerunChecks"))),

    updateChangeRequest: (input) =>
      cli
        .updatePullRequest({
          ...(input.maintainerCanModify === undefined
            ? {}
            : { maintainerCanModify: input.maintainerCanModify }),
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        })
        .pipe(Effect.mapError(fail("updateChangeRequest"))),

    comment: (input) => cli.commentOnPullRequest(input).pipe(Effect.mapError(fail("comment"))),

    submitReview: (input) => cli.submitReview(input).pipe(Effect.mapError(fail("submitReview"))),

    respondToThread: (input) => {
      const thread = {
        cwd: input.cwd,
        repository: input.repository,
        host: input.host,
        number: input.number,
        threadId: input.threadId,
      };
      const { body, resolved } = input;
      return cli
        .requireReviewThread(thread)
        .pipe(
          Effect.andThen(
            body === undefined ? Effect.void : cli.replyToReviewThread({ ...thread, body }),
          ),
          Effect.mapError(fail(body === undefined ? "setThreadResolution" : "replyToThread")),
          Effect.andThen(
            resolved === undefined
              ? Effect.void
              : cli
                  .setReviewThreadResolution({ ...thread, resolved })
                  .pipe(Effect.mapError(fail("setThreadResolution"))),
          ),
        );
    },
  };

  return provider;
});

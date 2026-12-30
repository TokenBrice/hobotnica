import { normalizeHost } from "@hobotnica/source-control-core/server/pullRequestUtils";
import {
  diffFileSection,
  truncateLongDiffLines,
} from "@hobotnica/source-control-core/server/diffFileRevisions";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { GraphQLClient, GraphQLClientError, GraphQLResolver } from "effect/graphql";
import * as RequestResolver from "effect/RequestResolver";
import {
  type PullRequestActor,
  type PullRequestComment,
  type PullRequestInvolvement,
  type PullRequestListState,
} from "@hobotnica/contracts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import {
  pageRows,
  pullRequestChecksFromContexts,
  pullRequestLookup,
  searchPhrase,
  toPullRequestActivityPage,
  toPullRequestCheckContextsPage,
  toPullRequestChecksRead,
  toPullRequestCore,
  toPullRequestRows,
  toPullRequestSummary,
  toPullRequestWatchFingerprint,
  toReviewThreadCommentsPage,
  toHeadWorkflowRuns,
  toLaterReviewThreadPage,
  toReviewThreadPage,
  toStackMembership,
  toViewerPermissions,
  decodePullRequestFilesJson,
  decodePullRequestStacksJson,
  reviewThreadConversation,
  type GitHubPullRequestActivity,
  type GitHubPullRequestActivityPage,
  type GitHubPullRequestListItem,
  type GitHubReviewThreadEntry,
  type GitHubReviewThreadPage,
} from "./gitHubPullRequestJson.ts";
import { type ProviderListCursor } from "@hobotnica/source-control-core/server/PullRequestProvider";

import {
  GitHubDiffCursorError,
  GitHubPullRequestReadError,
  GitHubRepositorySelectorError,
  GitHubSubjectScopeError,
  type GitHubPullRequestApiError,
} from "./gitHubPullRequestApiErrors.ts";
import type {
  GitHubPullRequestApi,
  GitHubPullRequestDiffSlice,
  GitHubPullRequestListBatch,
} from "./GitHubPullRequestApi.ts";
import {
  isGitHubServerError,
  isGraphQlClientError,
  isRefusedRequestedReviewersOnly,
  toleratingMissingPullRef,
  toleratingRefusedCheckSuites,
  type ApiContext,
} from "./gitHubPullRequestApiContext.ts";
import { requireValidatedGitHubRepository } from "./gitHubJsonHelpers.ts";
import {
  PullRequestCheckContexts,
  PullRequestCore,
  PullRequestCoreWithoutRequired,
  PullRequestOverview,
} from "./pullRequestReads.graphql.ts";

const { isNotFoundOnly } = GitHubGraphQlClient;
const decodePullRequestCore = Schema.decodeUnknownEffect(PullRequestCore.result);
const decodePullRequestCoreWithoutRequired = Schema.decodeUnknownEffect(
  PullRequestCoreWithoutRequired.result,
);
const decodePullRequestOverview = Schema.decodeUnknownEffect(PullRequestOverview.result);
const decodePullRequestCheckContexts = Schema.decodeUnknownEffect(PullRequestCheckContexts.result);

/** A large pull request can produce a multi-megabyte patch; past this it is truncated. */
const DIFF_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
// Withheld files are mostly minified bundles; megabyte lines would freeze the client's layout.
const WITHHELD_FILE_MAX_LINE_LENGTH = 1_000;
const DIFF_TIMEOUT = Duration.seconds(60);

const LIST_STATES: Record<PullRequestListState, ReadonlyArray<"OPEN" | "CLOSED" | "MERGED">> = {
  all: ["OPEN", "CLOSED", "MERGED"],
  open: ["OPEN"],
  closed: ["CLOSED", "MERGED"],
  merged: ["MERGED"],
};

interface GitHubPullRequestListPage<Item = GitHubPullRequestListItem> {
  readonly items: ReadonlyArray<Item>;
  readonly rawCount: number;
  readonly endCursor: string | null;
}

/**
 * Pages of up to a hundred until `rows` have arrived or GitHub has no more. Each page asks
 * for only the rows still missing, so the last one does not overshoot.
 */
const collect = Effect.fn("GitHubPullRequestApi.collect")(function* <Item, E>(
  rows: number,
  page: (after: string | null, rows: number) => Effect.Effect<GitHubPullRequestListPage<Item>, E>,
) {
  const countRows = (pages: ReadonlyArray<GitHubPullRequestListPage<Item>>) =>
    pages.reduce((total, read) => total + read.rawCount, 0);
  const pages: GitHubPullRequestListPage<Item>[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  let truncated = false;
  while (true) {
    const read: GitHubPullRequestListPage<Item> = yield* page(after, rows - countRows(pages));
    pages.push(read);
    const next = read.endCursor;
    if (next === null) break;
    // `truncated` also covers a cursor GitHub repeated before `rows` arrived.
    if (seen.has(next) || countRows(pages) >= rows) {
      truncated = true;
      break;
    }
    seen.add(next);
    after = next;
  }
  return {
    items: pages.flatMap((read) => read.items),
    rawCount: countRows(pages),
    truncated,
  };
});

const PULL_REQUEST_FALLBACK_MAX_ROWS = 1_000;

// Larger pages make GitHub drop patches and report those files as 0/0.
const DIFF_FILES_PAGE_SIZE = 30;

const REVIEW_THREAD_PAGES = 10;

const CHECK_CONTEXT_PAGES = 10;

/** Four parallel batches of 25 took ~2.1s; one batch of 100 took ~5.2s. */
const STAT_ALIASES_PER_REQUEST = 25;
// Cache checks stagger reads across scheduler ticks; allow time to batch.
const SUMMARY_BATCH_WINDOW = "10 millis";

/** Bound decimal length to prevent exponential notation in request paths. */
function diffCursorPage(cursor: string): number | null {
  return /^[1-9][0-9]{0,6}$/.test(cursor) ? Number(cursor) : null;
}

function matchesUnsortedListing(
  item: GitHubPullRequestListItem,
  input: {
    readonly state: PullRequestListState;
    readonly involvement: PullRequestInvolvement;
    readonly viewer: string;
  },
): boolean {
  const matchesState = input.state === "all" || item.state === input.state;
  const viewer = input.viewer.toLowerCase();
  const matchesInvolvement =
    input.involvement === "all" ||
    (input.involvement === "authored"
      ? item.author?.login.toLowerCase() === viewer
      : item.hasTeamReviewRequest ||
        item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer));
  return matchesState && matchesInvolvement;
}

const SEARCH_REPOSITORY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Unquoted repo: values must not inject qualifiers. */
function searchQuery(input: {
  readonly repositories: ReadonlyArray<string>;
  readonly state: PullRequestListState;
  readonly involvement: PullRequestInvolvement;
  readonly viewer: string;
  readonly query?: string | undefined;
  readonly cursor?: Pick<ProviderListCursor, "updatedBefore"> | undefined;
}): string | null {
  if (input.repositories.length === 0) return null;
  const repositories = input.repositories.map((repository) => repository.trim());
  if (!repositories.every((repository) => SEARCH_REPOSITORY.test(repository))) return null;
  const query = input.query?.trim() ?? "";
  return [
    "is:pr",
    ...(input.state === "open" ? ["is:open"] : []),
    ...(input.state === "closed" ? ["is:closed", "is:unmerged"] : []),
    ...(input.state === "merged" ? ["is:merged"] : []),
    ...(input.involvement === "authored" ? [`author:${input.viewer}`] : []),
    ...(input.involvement === "reviewing" ? [`review-requested:${input.viewer}`] : []),
    ...(query.length === 0 ? [] : [searchPhrase(query)]),
    ...(input.cursor === undefined ? [] : [`updated:<=${input.cursor.updatedBefore}`]),
    "sort:updated-desc",
    ...repositories.map((repository) => `repo:${repository}`),
  ].join(" ");
}

type PullRequestRef = Parameters<GitHubPullRequestApi["Service"]["getPullRequestDetail"]>[0];

export const makePullRequestReads = Effect.fn("GitHubPullRequestApi.makeReads")(function* (
  context: ApiContext,
) {
  const { api, client, decodeWith, found, graphql, readError, restRead, revalidatedRestRead } =
    context;
  const diffFilesPage = (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly number: number;
    readonly page: number;
  }): Effect.Effect<GitHubPullRequestDiffSlice, GitHubPullRequestApiError> =>
    requireValidatedGitHubRepository(input, "getPullRequestDiff").pipe(
      Effect.flatMap(({ apiPath }) => {
        const paging = `per_page=${DIFF_FILES_PAGE_SIZE}&page=${input.page}`;
        return api
          .rest({
            host: input.host,
            operation: "getPullRequestDiff",
            path: `${apiPath}/pulls/${input.number}/files?${paging}`,
            maxResponseBytes: DIFF_MAX_OUTPUT_BYTES,
            timeout: DIFF_TIMEOUT,
          })
          .pipe(
            Effect.flatMap((response) => {
              // Byte-truncated responses are unparseable JSON prefixes.
              if (response.truncated) {
                return Effect.fail(
                  readError(
                    input.cwd,
                    "getPullRequestDiff",
                    new Error(`Page ${input.page} of the changed files was too large to read.`),
                  ),
                );
              }
              return decodeWith(
                input.cwd,
                "getPullRequestDiff",
                decodePullRequestFilesJson,
                response.body,
              );
            }),
            Effect.map((files) => {
              // Use raw row counts so malformed files cannot prematurely end pagination.
              const morePages = files.rawCount >= DIFF_FILES_PAGE_SIZE;
              return {
                patch: files.patch,
                truncated: files.truncated,
                nextCursor: morePages ? String(input.page + 1) : null,
                ...(files.omittedFileStats.length === 0
                  ? {}
                  : { omittedFileStats: files.omittedFileStats }),
              };
            }),
          );
      }),
    );

  /** Older Enterprise servers may lack `isRequired`, and number the Actions app differently. */
  const isGitHubDotCom = (host: string) => host.toLowerCase() === "github.com";

  /**
   * Every check context of the head commit, a page at a time, for a rollup the first read cut at
   * its first hundred. Each page names the head it read, so a push mid-walk fails rather than
   * mixing two revisions' checks. `rollupState` is the newest page's word on every context, which
   * says what a walk that stopped short left unread.
   */
  const readAllCheckContexts = Effect.fn("GitHubPullRequestApi.readAllCheckContexts")(function* (
    input: PullRequestRef,
    operation: string,
    allowReserve: boolean,
    first: NonNullable<ReturnType<typeof toPullRequestCheckContextsPage>>,
  ) {
    const { owner, name } = yield* requireValidatedGitHubRepository(input, operation);
    const dotCom = isGitHubDotCom(input.host);
    const target = { ...input, operation, allowReserve };
    const contexts = [...first.contexts];
    let after = first.nextCursor;
    let rollupState = first.rollupState;
    for (let page = 1; after !== null && page < CHECK_CONTEXT_PAGES; page++) {
      const result = yield* (
        dotCom
          ? client.PullRequestCheckContexts({
              owner,
              name,
              number: input.number,
              after,
              workflowRuns: false,
            })
          : client.PullRequestCheckContextsWithoutRequired({
              owner,
              name,
              number: input.number,
              after,
            })
      ).pipe(graphql(target));
      const next = toPullRequestCheckContextsPage(result);
      if (next === null || next.headSha !== first.headSha) {
        return yield* readError(
          input.cwd,
          operation,
          new Error("Pull request head changed while reading checks."),
        );
      }
      rollupState = next.rollupState ?? rollupState;
      if (next.nextCursor === after) return { contexts, truncated: true, rollupState };
      contexts.push(...next.contexts);
      after = next.nextCursor;
    }
    return {
      contexts,
      truncated: first.nextCursor === null || after !== null,
      rollupState,
    };
  });

  // GitHub refuses a requested-reviewer list holding a team the viewer cannot see. Remember the
  // refusal so later reads of that pull request skip straight to the read without reviewers.
  const refusedReviewers = yield* Cache.make({
    capacity: 512,
    timeToLive: "10 minutes",
    lookup: (_key: string) => Effect.void,
  });
  const readRequestedReviewers = Effect.fn("GitHubPullRequestApi.readRequestedReviewers")(
    function* <A, E, R>(
      input: { readonly host: string; readonly repository: string; readonly number: number },
      wanted: number,
      read: (requestedReviewers: number) => Effect.Effect<A, E, R>,
    ) {
      const host = normalizeHost(input.host);
      const { fingerprint } = yield* api.credential(host);
      const key = `${fingerprint}\0${host}\0${input.repository.toLowerCase()}\0${input.number}`;
      if (yield* Cache.has(refusedReviewers, key)) return yield* read(0);
      return yield* read(wanted).pipe(
        Effect.catchIf(isRefusedRequestedReviewersOnly, () =>
          Cache.set(refusedReviewers, key, undefined).pipe(Effect.andThen(read(0))),
        ),
      );
    },
  );

  /** The first page of the head's checks, with its workflow runs on github.com. */
  const readHeadChecks = (input: PullRequestRef, operation: string) =>
    requireValidatedGitHubRepository(input, operation).pipe(
      Effect.flatMap(({ owner, name }) =>
        isGitHubDotCom(input.host)
          ? client
              .PullRequestCheckContexts({
                owner,
                name,
                number: input.number,
                after: null,
                workflowRuns: true,
              })
              .pipe(toleratingRefusedCheckSuites(decodePullRequestCheckContexts))
          : client.PullRequestCheckContextsWithoutRequired({
              owner,
              name,
              number: input.number,
              after: null,
            }),
      ),
    );

  const getPullRequestChecks: GitHubPullRequestApi["Service"]["getPullRequestChecks"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestChecks",
  )(function* (input) {
    const target = { ...input, operation: "getPullRequestChecks" };
    const allowReserve = yield* SourceControlRateLimit.Interactive;
    const result = yield* readHeadChecks(input, target.operation).pipe(
      graphql({ ...target, allowReserve }),
    );
    const first = yield* found(target)(toPullRequestCheckContextsPage(result));
    const all = first.hasNextPage
      ? yield* readAllCheckContexts(input, target.operation, allowReserve, first)
      : { contexts: first.contexts, truncated: false, rollupState: first.rollupState };
    return yield* found(target)(toPullRequestChecksRead(result, all.contexts, all));
  });

  const getPullRequestDetail: GitHubPullRequestApi["Service"]["getPullRequestDetail"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestDetail",
  )(function* (input) {
    const operation = "getPullRequestDetail";
    const { owner, name } = yield* requireValidatedGitHubRepository(input, operation);
    const dotCom = isGitHubDotCom(input.host);
    const allowReserve = yield* SourceControlRateLimit.Interactive;
    const subject = { owner, name, number: input.number };
    const comparison = { headRef: `refs/pull/${input.number}/head`, baseOid: true };
    const readWhole = readRequestedReviewers(input, 100, (requestedReviewers) =>
      dotCom
        ? client
            .PullRequestCore({
              ...subject,
              ...comparison,
              requestedReviewers,
              mergeQueue: true,
            })
            .pipe(toleratingMissingPullRef(decodePullRequestCore))
        : client
            .PullRequestCoreWithoutRequired({
              ...subject,
              ...comparison,
              requestedReviewers,
              mergeQueue: false,
            })
            .pipe(toleratingMissingPullRef(decodePullRequestCoreWithoutRequired)),
    );
    // The same answer from three documents read side by side. Null when they saw different heads.
    const readParts = Effect.fn("GitHubPullRequestApi.readDetailParts")(function* () {
      const [overview, mergeState, checks] = yield* Effect.all(
        [
          readRequestedReviewers(input, 100, (requestedReviewers) =>
            client
              .PullRequestOverview({
                ...subject,
                ...comparison,
                requestedReviewers,
                mergeQueue: true,
              })
              .pipe(toleratingMissingPullRef(decodePullRequestOverview)),
          ),
          client.PullRequestMergeState(subject),
          client
            .PullRequestCheckContexts({
              owner,
              name,
              number: input.number,
              after: null,
              workflowRuns: true,
            })
            .pipe(toleratingRefusedCheckSuites(decodePullRequestCheckContexts)),
        ],
        { concurrency: "unbounded" },
      );
      const pr = overview.repository?.pullRequest;
      const state = mergeState.repository?.pullRequest;
      const head = checks.repository?.pullRequest;
      if (overview.repository == null || pr == null || state == null || head == null) return null;
      if (state.headRefOid !== pr.headRefOid || head.headRefOid !== pr.headRefOid) return null;
      const result: PullRequestCore.Result = {
        repository: {
          ...overview.repository,
          pullRequest: { ...pr, ...state, commits: head.commits },
        },
      };
      return { result, workflowRuns: toHeadWorkflowRuns(checks) };
    });
    const target = { ...input, operation, allowReserve };
    const parts = dotCom ? yield* readParts().pipe(graphql(target)) : null;
    const result = parts?.result ?? (yield* readWhole.pipe(graphql(target)));
    const firstChecksPage = toPullRequestCheckContextsPage(result);
    const core = {
      ...(yield* found(target)(toPullRequestCore(result))),
      ...(parts?.workflowRuns === undefined ? {} : { workflowRuns: parts.workflowRuns }),
    };
    if (firstChecksPage?.hasNextPage !== true) return core;
    const all = yield* readAllCheckContexts(input, operation, allowReserve, firstChecksPage);
    // A gate superseded, a suite still going or a page unread on the first page may be answered
    // by a later one, so the whole rollup alone says which.
    const {
      supersededGateIds: _superseded,
      checksInProgress: _inProgress,
      checksTruncated: _truncated,
      checksState: _state,
      ...rest
    } = core;
    return {
      ...rest,
      ...pullRequestChecksFromContexts(all.contexts, {
        truncated: all.truncated,
        rollupState: all.rollupState,
      }),
    };
  });

  /** Preserve policy errors; map not-found per lookup and other failures to read errors. */
  const batchedRead = <A, E, R>(
    input: { readonly cwd: string; readonly host: string; readonly operation: string },
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    | Exclude<E, GraphQLClientError.GraphQLClientError>
    | GitHubPullRequestReadError
    | GitHubRequestPolicy.GitHubApiNotFoundError,
    Exclude<R, GitHubGraphQlClient.GitHubGraphQlTarget>
  > =>
    effect.pipe(
      Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
        host: input.host,
        operation: input.operation,
      }),
      Effect.mapError((error) =>
        !isGraphQlClientError(error)
          ? (error as Exclude<E, GraphQLClientError.GraphQLClientError>)
          : isNotFoundOnly(error)
            ? new GitHubRequestPolicy.GitHubApiNotFoundError({
                host: input.host,
                operation: input.operation,
                githubErrors: GitHubGraphQlClient.describeErrors(error),
              })
            : readError(input.cwd, input.operation, error),
      ),
    );

  // Batch by host/credential; isolate missing PRs.
  const summaryResolver = GraphQLResolver.aliased(client.PullRequestSummary, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const summaryWithStackResolver = GraphQLResolver.aliased(client.PullRequestSummaryWithStack, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const getPullRequestSummary: GitHubPullRequestApi["Service"]["getPullRequestSummary"] = Effect.fn(
    "GitHubPullRequestApi.getPullRequestSummary",
  )(
    function* (input) {
      const lookup = pullRequestLookup(input);
      if (lookup === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "getPullRequestSummary",
        });
      }
      const result = yield* input.host.toLowerCase() === "github.com"
        ? GraphQLResolver.request({ ...lookup, baseOid: true }, summaryWithStackResolver)
        : GraphQLResolver.request({ ...lookup, baseOid: true }, summaryResolver);
      const pullRequest = result.repository?.pullRequest;
      if (pullRequest == null) {
        return yield* new GitHubRequestPolicy.GitHubApiNotFoundError({
          host: input.host,
          operation: "getPullRequestSummary",
        });
      }
      return toPullRequestSummary(pullRequest);
    },
    (effect, input) =>
      effect.pipe((effect) =>
        batchedRead({ ...input, operation: "getPullRequestSummary" }, effect),
      ),
  );

  // A missing fingerprint triggers a full watch read; a failed request fails the whole batch.
  const watchFingerprintResolver = GraphQLResolver.aliased(client.PullRequestWatchFingerprint, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(
    RequestResolver.setDelay(SUMMARY_BATCH_WINDOW),
    RequestResolver.batchN(STAT_ALIASES_PER_REQUEST),
  );
  const getPullRequestWatchFingerprint: GitHubPullRequestApi["Service"]["getPullRequestWatchFingerprint"] =
    (input) => {
      const lookup = pullRequestLookup(input);
      if (lookup === null) return Effect.succeed(null);
      return GraphQLResolver.request(
        { ...lookup, mergeQueue: input.host.toLowerCase() === "github.com" },
        watchFingerprintResolver,
      ).pipe(
        Effect.map((result) => {
          const pullRequest = result.repository?.pullRequest;
          return pullRequest == null ? null : toPullRequestWatchFingerprint(pullRequest);
        }),
        Effect.catchIf(isNotFoundOnly, () => Effect.succeed(null)),
        (effect) => batchedRead({ ...input, operation: "getPullRequestWatchFingerprint" }, effect),
      );
    };

  const stackMembershipResolver = GraphQLResolver.aliased(client.PullRequestStackMembership, {
    batchKey: GitHubGraphQlClient.batchKey,
  }).pipe(RequestResolver.batchN(STAT_ALIASES_PER_REQUEST));

  return {
    listPullRequests: Effect.fn("GitHubPullRequestApi.listPullRequests")(function* (input) {
      const fallbackMaxRows = Math.max(input.limit + 1, PULL_REQUEST_FALLBACK_MAX_ROWS);
      const { owner, name } = yield* requireValidatedGitHubRepository(input, "listPullRequests");
      const query = searchQuery({ ...input, repositories: [`${owner}/${name}`] });
      if (query === null) {
        return yield* new GitHubRepositorySelectorError({
          cwd: input.cwd,
          operation: "listPullRequests",
        });
      }
      const target = { cwd: input.cwd, host: input.host, operation: "listPullRequests" };
      const toPage = (
        page: ReturnType<typeof toPullRequestRows>,
      ): GitHubPullRequestListPage & { readonly pageInfo: GraphQLClient.PageInfo } => ({
        items: page.rows.map((row) => row.item),
        rawCount: page.rawCount,
        endCursor: page.endCursor,
        pageInfo: { hasNextPage: page.endCursor !== null, endCursor: page.endCursor },
      });
      const brief = input.brief === true;
      const stacks = !brief && input.host.toLowerCase() === "github.com";
      // Search cannot exclude numbers, so the rows already delivered at the boundary come back
      // first; read past them so they do not use up the limit.
      const seenAt = new Set(input.cursor?.seenAt ?? []);
      const isSeen = (item: GitHubPullRequestListItem) =>
        item.updatedAt === input.cursor?.updatedBefore && seenAt.has(item.number);
      const read = (
        continues: boolean,
        requestedRows = input.limit + 1 + (continues ? seenAt.size : 0),
      ): Effect.Effect<GitHubPullRequestListBatch, GitHubPullRequestApiError> =>
        collect(requestedRows, (after, rows) =>
          (continues
            ? client
                .PullRequestSearch({
                  q: query,
                  first: pageRows(rows),
                  after,
                  stats: !brief,
                  brief,
                  skipReviewRequests: brief,
                })
                .pipe(Effect.map((result) => toPage(toPullRequestRows(result.search))))
            : client
                .PullRequestList({
                  owner,
                  name,
                  states: LIST_STATES[input.state],
                  first: pageRows(rows),
                  after,
                  stats: !brief,
                  brief,
                  // The fallback filters review requests locally, including team requests.
                  skipReviewRequests: brief && input.involvement !== "reviewing",
                })
                .pipe(
                  Effect.map((result) =>
                    toPage(toPullRequestRows(result.repository?.pullRequests)),
                  ),
                )
          ).pipe(graphql(target)),
        ).pipe(
          Effect.flatMap(({ items: rawItems, rawCount, truncated: cutShort }) => {
            const items = continues
              ? rawItems.filter((item) => !isSeen(item))
              : rawItems.filter((item) => matchesUnsortedListing(item, input));
            if (
              !continues &&
              items.length < input.limit &&
              rawCount >= requestedRows &&
              requestedRows < fallbackMaxRows
            ) {
              const nextRows = Math.min(requestedRows * 2, fallbackMaxRows);
              if (nextRows > requestedRows) return read(false, nextRows);
            }
            return Effect.succeed({
              items: items.slice(0, input.limit),
              // Probe one raw row past the limit; malformed rows must not prematurely end paging.
              truncated:
                cutShort ||
                (continues
                  ? rawCount - (rawItems.length - items.length) > input.limit
                  : items.length > input.limit || rawCount >= requestedRows),
              continues,
            });
          }),
        );
      // Unindexed repositories silently return no search rows, and search can fail while the
      // listing answers. The listing cannot apply a text query or an `updated:<=` cursor.
      const listingServes = input.cursor === undefined && (input.query?.trim().length ?? 0) === 0;
      const listed = read(true).pipe(
        Effect.matchEffect({
          onSuccess: (batch) =>
            batch.items.length > 0 || !listingServes ? Effect.succeed(batch) : read(false),
          onFailure: (error) =>
            listingServes && isGitHubServerError(error) ? read(false) : Effect.fail(error),
        }),
        Effect.filterOrElse(
          (batch) => !stacks || batch.items.length === 0,
          (batch) =>
            Effect.forEach(
              batch.items,
              (item) => {
                const lookup = pullRequestLookup({
                  repository: input.repository,
                  number: item.number,
                });
                if (lookup === null) return Effect.succeed(item);
                return GraphQLResolver.request(lookup, stackMembershipResolver).pipe(
                  Effect.map((result) => {
                    const pullRequest = result.repository?.pullRequest;
                    const stack = pullRequest == null ? undefined : toStackMembership(pullRequest);
                    return stack === undefined ? item : { ...item, stack };
                  }),
                  Effect.catch((error) =>
                    Effect.logWarning("Pull request stack membership enrichment failed", {
                      operation: "listPullRequestStackMemberships",
                      host: input.host,
                      error: error._tag,
                    }).pipe(Effect.as(item)),
                  ),
                );
              },
              { concurrency: "unbounded" },
            ).pipe(
              Effect.provideService(GitHubGraphQlClient.GitHubGraphQlTarget, {
                host: input.host,
                operation: "listPullRequestStackMemberships",
              }),
              Effect.map((items) => ({ ...batch, items })),
            ),
        ),
      );
      // GitHub answers a private repository the token cannot see as missing, and its error names
      // the credential that request carried. A personal credential is pinned for the whole
      // read, so a token changed mid-read does not split it; the app keeps the policy's fallback.
      const host = normalizeHost(input.host);
      return yield* api.credential(host).pipe(
        Effect.flatMap(({ token, fingerprint, source }) =>
          source === undefined || source === "app"
            ? listed
            : listed.pipe(
                Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
                  host,
                  token,
                  credentialFingerprint: fingerprint,
                  source,
                }),
              ),
        ),
      );
    }),

    getPullRequestSummary,
    getPullRequestWatchFingerprint,
    getPullRequestDetail,
    getPullRequestChecks,
    getPullRequestStack: Effect.fn("GitHubPullRequestApi.getPullRequestStack")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "getPullRequestStack");
      // Polled by the pull request sync for every linked pull request, so revalidate it.
      return yield* revalidatedRestRead({
        cwd: input.cwd,
        host: input.host,
        operation: "getPullRequestStack",
        path: `${apiPath}/stacks?pull_request=${input.number}`,
        decode: decodePullRequestStacksJson,
      }).pipe(
        // @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off - the fallback needs a non-null stack, which a predicate that also reads includeDetails cannot refine.
        Effect.flatMap((stack) => {
          if (!input.includeDetails || stack === null) return Effect.succeed(stack);
          return restRead({
            cwd: input.cwd,
            host: input.host,
            operation: "getPullRequestStack",
            path: `${apiPath}/stacks/${stack.number}`,
            decode: (raw) => decodePullRequestStacksJson(`[${raw}]`),
          });
        }),
        // 404 means stacks are unsupported; other failures must preserve synced stacks for a retry.
        Effect.catchTags({
          GitHubApiNotFoundError: () => Effect.succeed(null),
        }),
      );
    }),

    getPullRequestActivity: Effect.fn("GitHubPullRequestApi.getPullRequestActivity")(
      function* (input) {
        const { owner, name } = yield* requireValidatedGitHubRepository(
          input,
          "getPullRequestActivity",
        );
        let author: PullRequestActor | null = null;
        const remarks: PullRequestComment[] = [];
        let commentsAfter: string | null = null;
        let reviewsAfter: string | null = null;
        let withComments = true;
        let withReviews = true;
        const target = { ...input, operation: "getPullRequestActivity" };
        const readPage = Effect.fn("GitHubPullRequestApi.readActivityPage")(function* (
          page: number,
        ) {
          const read: GitHubPullRequestActivityPage = yield* client
            .PullRequestActivity({
              owner,
              name,
              number: input.number,
              head: page === 0,
              withComments,
              commentsAfter,
              withReviews,
              reviewsAfter,
            })
            .pipe(
              graphql(target),
              Effect.map(toPullRequestActivityPage),
              Effect.flatMap(found(target)),
            );
          if (page === 0) {
            author = read.author ?? null;
          }
          remarks.push(...read.remarks);
          commentsAfter = read.nextCommentsCursor;
          reviewsAfter = read.nextReviewsCursor;
          withComments = withComments && commentsAfter !== null;
          withReviews = withReviews && reviewsAfter !== null;
        });
        for (let page = 0; page < REVIEW_THREAD_PAGES; page++) {
          if (page > 0 && !withComments && !withReviews) break;
          yield* readPage(page);
        }
        return {
          author,
          comments: remarks.toSorted((left, right) =>
            left.createdAt.localeCompare(right.createdAt),
          ),
          truncated: commentsAfter !== null || reviewsAfter !== null,
        } satisfies GitHubPullRequestActivity;
      },
    ),

    getPullRequestDiff: Effect.fn("GitHubPullRequestApi.getPullRequestDiff")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "getPullRequestDiff");
      const filesPage = (page: number) =>
        diffFilesPage({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          page,
        });
      const fullDiff = (maxResponseBytes: number) =>
        api.rest({
          host: input.host,
          operation: "getPullRequestDiff",
          path: `${apiPath}/pulls/${input.number}`,
          accept: "application/vnd.github.diff",
          maxResponseBytes,
          timeout: DIFF_TIMEOUT,
        });
      // GitHub has no per-file diff, so a withheld file is cut from the whole patch here and
      // only its section reaches the client.
      const taggedFilesPage = (page: number) =>
        filesPage(page).pipe(
          Effect.map((slice) =>
            input.raw === true
              ? { ...slice, sourceKind: "filesPage" as const, sourcePageCursor: String(page) }
              : slice,
          ),
        );
      if (input.path !== undefined) {
        const path = input.path;
        return yield* fullDiff(WITHHELD_FILE_DIFF_MAX_OUTPUT_BYTES).pipe(
          Effect.flatMap((response) => {
            const section = response.truncated ? null : diffFileSection(response.body, path);
            if (section === null) {
              return Effect.fail(
                readError(
                  input.cwd,
                  "getPullRequestDiff",
                  new Error(
                    response.truncated
                      ? `The diff for ${path} is too large to load.`
                      : `GitHub's diff does not include ${path}.`,
                  ),
                ),
              );
            }
            return Effect.succeed({
              ...(input.raw === true ? { sourceKind: "path" as const } : {}),
              patch:
                input.raw === true
                  ? section
                  : truncateLongDiffLines(section, WITHHELD_FILE_MAX_LINE_LENGTH),
              truncated: false,
              nextCursor: null,
            });
          }),
        );
      }
      if (input.cursor !== undefined) {
        const page = diffCursorPage(input.cursor);
        return page === null
          ? yield* new GitHubDiffCursorError({ cwd: input.cwd })
          : yield* taggedFilesPage(page);
      }
      // A withheld file is read from the whole diff, so it is readable unless GitHub refused that.
      const readableFirstPage = () =>
        taggedFilesPage(1).pipe(
          Effect.map((slice): GitHubPullRequestDiffSlice => ({
            ...slice,
            withheldFilesReadable: true,
          })),
        );
      return yield* fullDiff(DIFF_MAX_OUTPUT_BYTES).pipe(
        Effect.flatMap((response) =>
          response.truncated
            ? readableFirstPage()
            : Effect.succeed({
                ...(input.raw === true ? { sourceKind: "whole" as const } : {}),
                patch: response.body,
                truncated: false,
                nextCursor: null,
              }),
        ),
        // Above 300 changed files (or about 20,000 lines), GitHub returns 406; use the paged
        // files API. That refusal also covers a single file's read, so none is offered.
        Effect.catchTags({
          GitHubApiResponseError: (error) => taggedFilesPage(1).pipe(Effect.mapError(() => error)),
        }),
      );
    }),

    getReviewThreadComments: Effect.fn("GitHubPullRequestApi.getReviewThreadComments")(
      function* (input) {
        const { owner, name } = yield* requireValidatedGitHubRepository(
          input,
          "getReviewThreadComments",
        );
        return yield* client
          .ReviewThreadComments({
            owner,
            name,
            number: input.number,
            threadId: input.threadId,
            after: input.cursor,
          })
          .pipe(
            graphql({ ...input, operation: "getReviewThreadComments" }),
            Effect.map(toReviewThreadCommentsPage),
            Effect.flatMap(({ belongsToPullRequest, ...page }) =>
              belongsToPullRequest
                ? Effect.succeed(page)
                : Effect.fail(
                    new GitHubSubjectScopeError({
                      cwd: input.cwd,
                      operation: "getReviewThreadComments",
                    }),
                  ),
            ),
          );
      },
    ),

    listReviewThreadComments: Effect.fn("GitHubPullRequestApi.listReviewThreadComments")(
      function* (input) {
        const { owner, name } = yield* requireValidatedGitHubRepository(
          input,
          "listReviewThreadComments",
        );
        const target = { ...input, operation: "listReviewThreadComments" };
        const first: GitHubReviewThreadPage = yield* readRequestedReviewers(
          input,
          50,
          (requestedReviewers) =>
            client.ReviewThreads({ owner, name, number: input.number, requestedReviewers }),
        ).pipe(graphql(target), Effect.map(toReviewThreadPage), Effect.flatMap(found(target)));
        const entries: GitHubReviewThreadEntry[] = [...first.threads];
        const botLogins = new Set(first.botLogins);
        const { reviewers, viewer, dismissalsByReviewId } = first;
        let cursor = first.nextCursor;
        let page = 1;
        // Later pages carry the threads alone; the PR-wide fields above come from the first.
        while (cursor !== null && page < REVIEW_THREAD_PAGES) {
          const later: Pick<GitHubReviewThreadPage, "threads" | "nextCursor" | "botLogins"> =
            yield* client
              .ReviewThreadPages({ owner, name, number: input.number, after: cursor })
              .pipe(
                graphql(target),
                Effect.map(toLaterReviewThreadPage),
                Effect.flatMap(found(target)),
              );
          entries.push(...later.threads);
          for (const login of later.botLogins) botLogins.add(login);
          cursor = later.nextCursor;
          page += 1;
        }

        const reviewThreads = entries.map((entry) => ({
          ...entry.thread,
          commentCount: entry.commentCount,
          ...(entry.nextCommentCursor === null
            ? {}
            : { nextCommentsCursor: entry.nextCommentCursor }),
        }));
        return {
          comments: reviewThreadConversation(reviewThreads),
          dismissalsByReviewId,
          reviewThreads,
          commentCount: entries.reduce((total, entry) => total + entry.commentCount, 0),
          truncated: cursor !== null || entries.some((entry) => entry.nextCommentCursor !== null),
          reviewThreadsTruncated: cursor !== null,
          reviewers,
          botLogins,
          viewer,
        };
      },
    ),

    getViewerAccess: Effect.fn("GitHubPullRequestApi.getViewerAccess")(function* (input) {
      const operation = "getViewerAccess";
      const { owner, name } = yield* requireValidatedGitHubRepository(input, operation);
      return yield* client
        .ViewerPermissions({ owner, name, number: input.number })
        .pipe(
          graphql({ ...input, operation }),
          Effect.map(toViewerPermissions),
          Effect.flatMap(found({ ...input, operation })),
        );
    }),
  } satisfies Partial<GitHubPullRequestApi["Service"]>;
});

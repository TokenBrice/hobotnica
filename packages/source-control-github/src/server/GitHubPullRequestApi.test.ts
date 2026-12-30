import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, afterEach, assert, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Redacted from "effect/Redacted";

import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@hobotnica/source-control-testing/TestSourceControlHost";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import type { GitHubPullRequestApiError } from "./gitHubPullRequestApiErrors.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import { KnownWorkflowRuns, makeChecksRevalidator } from "./gitHubConditionalChecks.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});
const mockedAppToken = vi.fn<(host: string) => Effect.Effect<Option.Option<string>>>(
  () => Effect.succeedNone,
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// GitHub's field-level reviewer refusal; the surrounding response data is synthetic.
const refusedReviewer = {
  type: "FORBIDDEN",
  message: "Resource not accessible by integration",
  path: ["repository", "pullRequest", "reviewRequests", "nodes", 0, "requestedReviewer"],
};
// What GitHub answers for a pull request that has no `refs/pull/<number>/head`.
const unresolvedPullRef = {
  type: "NOT_FOUND",
  message: "Could not resolve head ref 'refs/pull/7/head'.",
  path: ["repository", "pullRequest", "baseRef", "compare"],
};
const pullRequestInput = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
type PullRequestRead = (
  input: typeof pullRequestInput,
) => Effect.Effect<unknown, GitHubPullRequestApiError>;
const refusedReviewerResponse = () =>
  Effect.succeed(output(encodeJson({ ...coreResponse(), errors: [refusedReviewer] })));

const coreResponse = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
  data: {
    repository: {
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
      autoMergeAllowed: true,
      viewerPermission: "WRITE",
      pullRequest: {
        number: 7,
        title: "Pull request 7",
        url: "https://github.com/acme/web/pull/7",
        body: "",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        reviewDecision: null,
        additions: 0,
        deletions: 0,
        changedFiles: 0,
        mergedAt: null,
        mergeCommit: null,
        mergedBy: null,
        closedAt: null,
        isCrossRepository: false,
        maintainerCanModify: true,
        headRepositoryOwner: null,
        headRepository: null,
        headRef: null,
        author: null,
        autoMergeRequest: null,
        headRefName: "feature",
        baseRefName: "main",
        headRefOid: "abc123",
        state: "OPEN",
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        viewerCanUpdate: true,
        viewerDidAuthor: false,
        viewerCanUpdateBranch: true,
        baseRef: { compare: { behindBy: 2 } },
        reviewRequests: { nodes: [] },
        labels: { nodes: [] },
        commits: { nodes: [] },
        ...pullRequest,
      },
    },
  },
});

type ApiCall =
  | {
      readonly kind: "graphql";
      readonly authorization: string | undefined;
      readonly partial?: boolean;
      readonly operationName?: string;
      readonly host: string;
      readonly operation: string;
      readonly query: string;
      readonly variables?: Readonly<Record<string, unknown>>;
    }
  | ({ readonly kind: "rest" } & GitHubRest.GitHubRestInput);

type ApiAnswer = Effect.Effect<GitHubRest.GitHubRestResponse, GitHubRequestPolicy.GitHubApiError>;

const mockedExecute = vi.fn<(call: ApiCall) => ApiAnswer>();
const defaultCredential = (host: string) =>
  Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:token` });
const mockedCredential =
  vi.fn<
    (
      host: string,
      options?: { readonly personal?: boolean },
    ) => Effect.Effect<GitHubRequestPolicy.GitHubHeldCredential, GitHubRequestPolicy.GitHubApiError>
  >(defaultCredential);
const mockedStackMemberships = vi.fn<(call: ApiCall) => ApiAnswer>(() =>
  Effect.succeed(output('{"data":{}}')),
);

const mockApi = Layer.succeed(
  GitHubRest.GitHubRest,
  GitHubRest.GitHubRest.of({
    rest: (input) => mockedExecute({ kind: "rest", ...input }),
    credential: (host, options) => mockedCredential(host, options),
    appCredential: () => Effect.succeedNone,
  }),
);

const mockHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const host = new URL(request.url).hostname.replace(/^api\./, "");
      const sent =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              readonly query: string;
              readonly operationName: string;
              readonly variables: Readonly<Record<string, unknown>>;
            })
          : { query: "", operationName: "", variables: {} };
      const call: ApiCall = {
        kind: "graphql",
        authorization: request.headers["authorization"],
        host,
        operation: "batch",
        operationName: sent.operationName,
        query: sent.query,
        variables: sent.variables,
        partial: true,
      };
      const answer = yield* (
        sent.query.startsWith("query PullRequestStackMembership(")
          ? mockedStackMemberships
          : mockedExecute
      )(call).pipe(
        Effect.catchTags({
          GitHubApiResponseError: (error) =>
            Effect.succeed(output('{"message":"Bad gateway"}', false, false, {}, error.status)),
        }),
        Effect.orDie,
      );
      // Empty mutation mocks still need the selected GraphQL root field.
      const body =
        answer.body === "{}" && sent.query.startsWith("mutation ")
          ? encodeJson(mutationAnswer(sent.query))
          : answer.body;
      return HttpClientResponse.fromWeb(
        request,
        new Response(body, {
          status: answer.status,
          headers: { "content-type": "application/json", ...answer.headers },
        }),
      );
    }),
  ),
);

const layer = it.layer(
  GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(mockApi),
    Layer.provideMerge(GitHubRequestPolicy.layer),
    Layer.provideMerge(
      Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
        enabled: false,
        token: (host) => mockedAppToken(host),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
    Layer.provideMerge(mockHttp),
    Layer.provideMerge(
      Layer.succeed(GitHubCredentials.GitHubCredentials, {
        get: (host) =>
          mockedCredential(host).pipe(
            Effect.map((held) => ({ source: "gh" as const, ...held, host })),
            Effect.mapError(() => new GitHubCredentials.GitHubCliMissingError({ host })),
          ),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(NodeServices.layer),
  ),
  { buildPerTest: true },
);

function output(
  body: string,
  truncated = false,
  invalidUtf8 = false,
  headers: Readonly<Record<string, string>> = {},
  status = 200,
): GitHubRest.GitHubRestResponse {
  return { status, headers, body, truncated, invalidUtf8 };
}

function graphqlQuota(remaining: number, resetAt = "2099-08-13T14:00:00Z") {
  return {
    "x-ratelimit-resource": "graphql",
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(Date.parse(resetAt) / 1000),
  };
}

const rowDefaults = {
  author: null,
  state: "OPEN",
  isDraft: false,
  mergeable: "UNKNOWN",
  reviewDecision: null,
  latestReviews: { nodes: [] },
  mergedAt: null,
  reviewRequests: { nodes: [] },
  labels: { nodes: [] },
  commits: { nodes: [] },
};

const lastPage = { hasNextPage: false, endCursor: null };

function rows(
  count: number,
  firstNumber: number,
  overrides: (number: number) => Readonly<Record<string, unknown>> = () => ({}),
): ReadonlyArray<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => {
    const number = firstNumber + index;
    const { reviewRequests, checks, ...rest } = overrides(number) as {
      reviewRequests?: ReadonlyArray<Record<string, string>>;
      checks?: string;
    } & Record<string, unknown>;
    return {
      ...rowDefaults,
      number,
      title: `Pull request ${number}`,
      url: `https://github.com/acme/web/pull/${number}`,
      headRefName: "feat/page",
      baseRefName: "main",
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-07-02T00:00:00Z",
      repository: { nameWithOwner: "acme/web" },
      ...(reviewRequests === undefined
        ? {}
        : {
            reviewRequests: {
              nodes: reviewRequests.map((requestedReviewer) => ({
                requestedReviewer: {
                  __typename: "slug" in requestedReviewer ? "Team" : "User",
                  ...requestedReviewer,
                },
              })),
            },
          }),
      ...(checks === undefined
        ? {}
        : { commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] } }),
      ...rest,
    };
  });
}

function pullRequests(
  count: number,
  firstNumber: number,
  overrides?: (number: number) => Readonly<Record<string, unknown>>,
): string {
  return encodeJson({
    data: {
      search: { pageInfo: lastPage, nodes: rows(count, firstNumber, overrides) },
    },
  });
}

function listedPullRequests(
  count: number,
  firstNumber: number,
  overrides?: (number: number) => Readonly<Record<string, unknown>>,
): string {
  return encodeJson({
    data: {
      repository: {
        pullRequests: {
          pageInfo: lastPage,
          nodes: rows(count, firstNumber, overrides),
        },
      },
    },
  });
}

const emptySearch = () => output(pullRequests(0, 1));
const emptyList = () => output(listedPullRequests(0, 1));

function pullRequestFiles(count: number, firstIndex: number): string {
  return encodeJson(
    Array.from({ length: count }, (_, index) => ({
      filename: `src/file${firstIndex + index}.ts`,
      status: "modified",
      patch: "@@ -1 +1 @@\n-old\n+new",
    })),
  );
}

function threadComments(
  ids: ReadonlyArray<string>,
  endCursor: string | null,
  totalCount = ids.length,
  author: Readonly<Record<string, unknown>> | null = null,
) {
  return {
    totalCount,
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
    nodes: ids.map((id) => ({
      id,
      author,
      body: id,
      createdAt: "2026-07-01T00:00:00Z",
      lastEditedAt: null,
      url: `https://github.com/acme/web/pull/7#discussion_${id}`,
      isMinimized: false,
      pullRequestReview: null,
      reactionGroups: [],
    })),
  };
}

function thread(id: string, ...commentIds: ReadonlyArray<string>) {
  return {
    id,
    path: "src/a.ts",
    line: 1,
    diffSide: "RIGHT",
    isResolved: false,
    isOutdated: false,
    comments: threadComments(commentIds, null),
  };
}

function reviewThreadsPage(
  nodes: ReadonlyArray<Record<string, unknown>>,
  endCursor: string | null,
  requestedReviewers: ReadonlyArray<Record<string, unknown>> = [],
): string {
  return encodeJson({
    data: {
      viewer: { login: "viewer" },
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: nodes.length,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes,
          },
          viewerCanUpdate: true,
          viewerDidAuthor: false,
          author: null,
          reactionGroups: [],
          comments: { nodes: [] },
          reviews: { nodes: [] },
          reviewRequests: {
            nodes: requestedReviewers.map((requestedReviewer) => ({ requestedReviewer })),
          },
          latestReviews: { nodes: [] },
          reviewDismissals: { pageInfo: lastPage, nodes: [] },
          commits: { nodes: [] },
        },
      },
    },
  });
}

function threadCommentsPage(
  ids: ReadonlyArray<string>,
  endCursor: string | null,
  totalCount: number,
  pullRequestId = "PR_7",
): string {
  return encodeJson({
    data: {
      viewer: { login: "viewer" },
      repository: { pullRequest: { id: "PR_7" } },
      node: {
        __typename: "PullRequestReviewThread",
        pullRequest: { id: pullRequestId },
        comments: threadComments(ids, endCursor, totalCount),
      },
    },
  });
}

const diffRefused = new GitHubRequestPolicy.GitHubApiResponseError({
  host: "github.com",
  operation: "getPullRequestDiff",
  status: 406,
});

function callAt(index: number): ApiCall {
  const call = mockedExecute.mock.calls[index];
  assert.isDefined(call);
  return call[0];
}

function varsAt(index: number): Readonly<Record<string, unknown>> {
  const call = callAt(index);
  assert.strictEqual(call.kind, "graphql");
  return call.kind === "graphql" ? (call.variables ?? {}) : {};
}

function queryAt(index: number): string {
  const call = callAt(index);
  return call.kind === "graphql" ? call.query : "";
}

function pathAt(index: number): string {
  const call = callAt(index);
  return call.kind === "rest" ? call.path : "";
}

function searchOfCall(index: number): string | undefined {
  const q = callAt(index).kind === "graphql" ? varsAt(index)["q"] : undefined;
  return typeof q === "string" ? q : undefined;
}

function matches(call: ApiCall, needle: string): boolean {
  return call.kind === "graphql"
    ? call.operationName === needle || call.query.includes(needle)
    : call.path.includes(needle);
}

function route(...routes: ReadonlyArray<readonly [needle: string, body: unknown]>): void {
  mockedExecute.mockImplementation((call) => {
    const match = routes.find(([needle]) => matches(call, needle));
    return Effect.succeed(
      output(
        match !== undefined
          ? encodeJson(match[1])
          : call.kind === "graphql" && call.query.startsWith("mutation ")
            ? encodeJson(mutationAnswer(call.query))
            : "{}",
      ),
    );
  });
}

/** The three documents a github.com detail is read from, each answered with the whole of it. */
const detailRoutes = (answer: unknown) =>
  ["PullRequestOverview", "PullRequestMergeState", "PullRequestCheckContexts"].map(
    (document) => [`query ${document}`, answer] as const,
  );

/** A github.com detail whose checks go on past the first page. */
function serveDetail(answer: unknown, laterPage: (after: string) => string): void {
  mockedExecute.mockImplementation((call) => {
    const after = call.kind === "graphql" ? call.variables?.["after"] : undefined;
    return Effect.succeed(
      output(typeof after === "string" ? laterPage(after) : encodeJson(answer)),
    );
  });
}

function mutationAnswer(query: string) {
  const root = /\)\{(\w+)(?:\(|\{|@)/.exec(query)?.[1];
  return { data: root === undefined ? {} : { [root]: null } };
}

function variablesOf(needle: string): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return mockedExecute.mock.calls.flatMap(([call]) =>
    call.kind === "graphql" && matches(call, needle) ? [call.variables ?? {}] : [],
  );
}

function restCallsTo(needle: string): ReadonlyArray<GitHubRest.GitHubRestInput> {
  return mockedExecute.mock.calls.flatMap(([call]) =>
    call.kind === "rest" && call.path.includes(needle) ? [call] : [],
  );
}

/** Route before the node-ID lookup, whose document is contained in this scope query. */
const SUBJECT_SCOPE_QUERY = "PullRequestSubject";
const checkRun = (fields: Record<string, unknown>) => ({
  __typename: "CheckRun",
  id: "CR_1",
  permalink: "https://github.com/acme/project/checks",
  name: "",
  status: "COMPLETED",
  conclusion: null,
  startedAt: null,
  completedAt: null,
  detailsUrl: null,
  isRequired: false,
  checkSuite: { status: "COMPLETED", workflowRun: null },
  ...fields,
});

const checkContextsPage = (
  nodes: ReadonlyArray<Record<string, unknown>>,
  endCursor: string | null,
  headRefOid = "abc123",
  rollupState = "SUCCESS",
) =>
  encodeJson({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid,
          headRefName: "feat/page",
          headRepositoryOwner: null,
          isCrossRepository: false,
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: rollupState,
                    contexts: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });

const coreWithChecks = (
  nodes: ReadonlyArray<Record<string, unknown>>,
  endCursor: string | null,
  rollupState = "SUCCESS",
) =>
  coreResponse({
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              state: rollupState,
              contexts: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
            },
          },
        },
      ],
    },
  });

const GATE_RUN = {
  event: "pull_request",
  workflow: { id: "W_kwDOAAAAAAAAtQ", name: "Pull Request Checks" },
};
const GATE_JOB_URL = "https://github.com/acme/web/actions/runs/47458139862/job/145478717300";
const workflowCheck = (runNumber: number, suiteStatus: string, fields: Record<string, unknown>) =>
  checkRun({
    ...fields,
    checkSuite: { status: suiteStatus, workflowRun: { ...GATE_RUN, runNumber } },
  });

const workflowApprovalInput = {
  ...pullRequestInput,
  headSha: "abc123",
  headBranch: "feat/page",
  headRepositoryOwner: "octocat",
  isCrossRepository: true,
};

const workflowApprovalDetail = (headRefOid = "abc123", isCrossRepository = true) =>
  coreResponse({
    headRefName: "feat/page",
    headRefOid,
    isCrossRepository,
    headRepositoryOwner: { __typename: "User", login: isCrossRepository ? "octocat" : "acme" },
  });

const heads = (numbers: ReadonlyArray<number>, isCrossRepository = true) => ({
  data: {
    repository: {
      pullRequests: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: numbers.map((number) => ({
          number,
          headRefOid: "abc123",
          isCrossRepository,
          headRepositoryOwner: {
            __typename: "User",
            login: isCrossRepository ? "octocat" : "acme",
          },
        })),
      },
    },
  },
});

const workflowRuns = (ids: ReadonlyArray<number>) => ({
  workflow_runs: ids.map((id) => ({
    id,
    name: id === 10 ? "build" : `run ${id}`,
    html_url: `https://example.com/${id}`,
    pull_requests: [{ number: id === 12 ? 8 : 7 }],
  })),
});

function workflowApprovalRoutes(
  detail: (document: string | undefined) => unknown,
  headsAnswer: unknown,
  runsAnswer: unknown,
): void {
  mockedExecute.mockImplementation((call) =>
    Effect.sync(() =>
      output(
        call.kind === "rest"
          ? call.path.endsWith("/approve")
            ? ""
            : encodeJson(runsAnswer)
          : call.operationName === "PullRequestHeads"
            ? encodeJson(headsAnswer)
            : encodeJson(detail(call.operationName)),
      ),
    ),
  );
}

const NODE_ID_QUERY = "PullRequestNodeId";
const nodeIdAnswer = (id: string) => ({ data: { repository: { pullRequest: { id } } } });

afterEach(() => {
  mockedExecute.mockReset();
  mockedStackMemberships.mockReset();
  mockedCredential.mockReset();
  mockedAppToken.mockReset();
  mockedCredential.mockImplementation(defaultCredential);
});

it.effect(
  "keeps a verified credential through an auth switch and separates token fingerprints",
  () =>
    Effect.gen(function* () {
      let activeToken = "broad-credential";
      const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> =
        [];
      const credentials = Layer.succeed(
        GitHubCredentials.GitHubCredentials,
        GitHubCredentials.GitHubCredentials.of({
          get: (host) =>
            Effect.sync(() => ({
              host,
              token: Redacted.make(activeToken),
              source: "gh" as const,
              fingerprint: `${host}:${activeToken.length}${activeToken.at(-1)}`,
            })),
          saved: () => Effect.succeedNone,
          fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
          invalidate: () => Effect.void,
        }),
      );
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push({ url: request.url, authorization: request.headers["authorization"] });
            const body = request.url.endsWith("/user")
              ? { id: 123, login: "same-account" }
              : {
                  data: {
                    repository: { pullRequest: { id: "PR_1" } },
                    addComment: { clientMutationId: null },
                  },
                };
            return HttpClientResponse.fromWeb(
              request,
              new Response(encodeJson(body), { headers: { "content-type": "application/json" } }),
            );
          }),
        ),
      );
      const cli = yield* GitHubPullRequestApi.make.pipe(
        Effect.provide(
          GitHubAppAccess.layer.pipe(
            Layer.provideMerge(GitHubRest.layer),
            Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
            Layer.provideMerge(GitHubQuota.layer),
            Layer.provideMerge(SourceControlRateLimit.layer),
            Layer.merge(TestSourceControlHost.layer()),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
      const input = { cwd: "/repo", host: "github.com" };
      const first = yield* cli.withVerifiedCredential(input, (identity) =>
        Effect.gen(function* () {
          activeToken = "restricted-credential";
          expect(yield* cli.getViewerLogin(input)).toBe("same-account");
          yield* cli.commentOnPullRequest({
            ...input,
            repository: "owner/repo",
            number: 1,
            body: "comment",
          });
          return identity;
        }),
      );
      const second = yield* cli.withVerifiedCredential(input, Effect.succeed);
      expect(first.accountId).toBe(second.accountId);
      expect(first.credentialFingerprint).not.toBe(second.credentialFingerprint);
      expect(encodeJson([first, second])).not.toContain("broad-credential");
      expect(encodeJson([first, second])).not.toContain("restricted-credential");
      expect(
        requests
          .filter((request) => request.url.endsWith("/graphql"))
          .map((request) => request.authorization),
      ).toEqual(["Bearer broad-credential", "Bearer broad-credential"]);
      expect(
        requests
          .filter((request) => request.url.endsWith("/user"))
          .map((request) => request.authorization),
      ).toEqual(["Bearer broad-credential", "Bearer restricted-credential"]);
      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "123",
        viewer: "same-account",
      });
    }),
);

layer("GitHubPullRequestApi.layer", (it) => {
  it.effect("patches only supplied metadata in one request per edit", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output("")));
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* api.updatePullRequest({ ...pullRequestInput, maintainerCanModify: false });
      yield* api.updatePullRequest({ ...pullRequestInput, title: "Updated", body: "" });
      expect(mockedExecute).toHaveBeenCalledTimes(2);
      const edits = restCallsTo("repos/acme/web/pulls/7");
      expect(edits.map((edit) => edit.body)).toEqual([
        { maintainer_can_modify: false },
        { title: "Updated", body: "" },
      ]);
      for (const edit of edits) {
        expect(edit).toMatchObject({
          host: "github.com",
          method: "PATCH",
          discardSuccessBody: true,
        });
      }
    }),
  );

  it.effect("tails Actions job logs and re-runs a run's failed jobs together", () =>
    Effect.gen(function* () {
      const runOf: Record<string, number> = {
        "11": 10,
        "12": 10,
        "21": 20,
        "41": 40,
        "42": 40,
        "51": 50,
        "52": 50,
      };
      const runJobs: Record<string, Array<{ id: number; conclusion: string }>> = {
        "10": [
          { id: 11, conclusion: "failure" },
          { id: 12, conclusion: "cancelled" },
        ],
        // 41 passed and is asked for by name; 43 failed but was not selected.
        "40": [
          { id: 41, conclusion: "success" },
          { id: 42, conclusion: "failure" },
          { id: 43, conclusion: "failure" },
        ],
        "50": [
          { id: 51, conclusion: "failure" },
          { id: 52, conclusion: "failure" },
        ],
      };
      mockedExecute.mockImplementation((call) => {
        if (call.kind !== "rest") return Effect.succeed(output("{}"));
        const log = /actions\/jobs\/(\d+)\/logs$/.exec(call.path);
        if (/check-runs\/(11|601)\/annotations/.test(call.path))
          return Effect.succeed(
            output(
              encodeJson([
                { path: "test.ts", start_line: 8, annotation_level: "failure", message: "Broken" },
              ]),
            ),
          );
        if (log?.[1] === "17")
          return Effect.succeed(
            output(
              "##[group]Run setup\nsetup ok\n##[group]Run tests\n" +
                "x\n".repeat(210_000) +
                "##[error]Tests failed\n##[group]Run cleanup\ncleanup ok",
            ),
          );
        if (log?.[1] === "13") return Effect.succeed(output("one long line", true));
        if (log?.[1] === "15") return Effect.succeed(output("x".repeat(100_000)));
        if (log?.[1] === "14") {
          return Effect.fail(
            new GitHubRequestPolicy.GitHubApiAuthenticationError({
              host: "github.com",
              operation: "readCheckLog",
            }),
          );
        }
        // Job 16 never started, so GitHub holds no log; its check run explains why.
        if (log?.[1] === "16") {
          return Effect.fail(
            new GitHubRequestPolicy.GitHubApiNotFoundError({
              host: "github.com",
              operation: "readCheckLog",
            }),
          );
        }
        if (/check-runs\/16\/annotations/.test(call.path)) {
          return Effect.succeed(
            output(
              encodeJson([
                {
                  annotation_level: "failure",
                  message: "The job was not started because of a billing problem.",
                },
              ]),
            ),
          );
        }
        if (log) return Effect.succeed(output("setup\nbuild\nError: boom\n"));
        const job = /actions\/jobs\/(\d+)$/.exec(call.path);
        if (job) return Effect.succeed(output(encodeJson({ run_id: runOf[job[1]!] })));
        const run = /actions\/runs\/(\d+)\/jobs\?/.exec(call.path);
        if (run) {
          const jobs = runJobs[run[1]!] ?? [];
          // Run 50 has more jobs than one page shows.
          const total = run[1] === "50" ? 150 : jobs.length;
          return Effect.succeed(output(encodeJson({ total_count: total, jobs })));
        }
        return Effect.succeed(output("{}"));
      });
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const job = (id: number, run: number) => ({
        name: `job ${id}`,
        url: `https://github.com/octo/repo/actions/runs/${run}/job/${id}`,
      });
      const external = { name: "Vercel", url: "https://vercel.com/octo/repo/deployments/1" };
      const logs = yield* api.readCheckLogs({
        host: "github.com",
        repository: "octo/repo",
        checks: [job(11, 10), { ...external, checkRunId: "601" }],
        tailLines: 2,
      });
      expect(logs).toMatchObject([
        {
          name: "job 11",
          log: "build\nError: boom",
          truncated: true,
          detail: null,
          annotations: [{ path: "test.ts", line: 8, message: "Broken" }],
        },
        { name: "Vercel", log: null, annotations: [{ path: "test.ts", line: 8 }] },
      ]);
      const capped = { host: "github.com", repository: "octo/repo", tailLines: 5 };
      expect(yield* api.readCheckLogs({ ...capped, checks: [job(13, 30)] })).toMatchObject([
        { log: "one long line", truncated: true },
      ]);
      expect(
        yield* api.readCheckLogs({
          ...capped,
          checks: [job(17, 30)],
          failedStepOnly: true,
          filter: "FAILED",
        }),
      ).toMatchObject([{ log: "##[error]Tests failed" }]);
      const refused = yield* Effect.flip(api.readCheckLogs({ ...capped, checks: [job(14, 30)] }));
      const [unstarted] = yield* api.readCheckLogs({ ...capped, checks: [job(16, 30)] });
      expect(unstarted?.detail).toContain("The job was not started because of a billing problem.");
      const [huge] = yield* api.readCheckLogs({ ...capped, checks: [job(15, 30)] });
      expect(huge?.log?.length).toBe(32_000);
      expect(huge?.truncated).toBe(true);
      expect(refused._tag).toBe("GitHubApiAuthenticationError");

      const reruns = yield* api.rerunChecks({
        host: "github.com",
        repository: "octo/repo",
        checks: [
          job(11, 10),
          job(12, 10),
          { name: "solo", url: "https://github.com/octo/repo/runs/21" },
          external,
          job(41, 40),
          { name: "job 42", url: "https://github.com/octo/repo/actions/runs/40/jobs/42" },
          job(51, 50),
          job(52, 50),
        ],
      });
      expect(reruns.map(({ name, rerun }) => [name, rerun])).toEqual([
        ["job 11", true],
        ["job 12", true],
        ["solo", true],
        ["Vercel", false],
        ["job 41", true],
        ["job 42", false],
        ["job 51", true],
        ["job 52", false],
      ]);
      expect(
        mockedExecute.mock.calls.flatMap(([call]) =>
          call.kind === "rest" && call.method === "POST" ? [call.path] : [],
        ),
      ).toEqual([
        "repos/octo/repo/actions/runs/10/rerun-failed-jobs",
        "repos/octo/repo/actions/jobs/21/rerun",
        "repos/octo/repo/actions/jobs/41/rerun",
        "repos/octo/repo/actions/jobs/51/rerun",
      ]);
    }),
  );

  it.effect(
    "strips the BOM, ANSI sequences and line time stamps before the failed-step and line filters",
    () =>
      Effect.gen(function* () {
        const stamp = "2026-12-06T16:55:12.6458087Z ";
        const stamped = (line: string) => `${stamp}${line}`;
        const failing = [
          "\uFEFF" + stamped("##[group]Run setup"),
          stamped("\x1b[32m✓\x1b[22m leaves a fetched tail"),
          stamped("##[group]Run tests"),
          stamped("\x1b[2m##[error]Tests failed\x1b[22m"),
          stamped("\x1b]8;;https://example.com\x1b\\linked output\x1b]8;;\x1b\\"),
        ].join("\n");
        const job = (id: number) => ({
          name: `job ${id}`,
          url: `https://github.com/octo/repo/actions/runs/30/job/${id}`,
        });
        mockedExecute.mockImplementation((call) => {
          if (call.kind !== "rest") return Effect.succeed(output("{}"));
          const log = /actions\/jobs\/(\d+)\/logs$/.exec(call.path);
          if (log?.[1] === "60") return Effect.succeed(output(failing));
          if (log?.[1] === "61") return Effect.succeed(output(stamped("no error here")));
          if (log?.[1] === "62") return Effect.succeed(output(""));
          return Effect.succeed(output("{}"));
        });
        const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const base = { host: "github.com", repository: "octo/repo" };

        const [stripped] = yield* api.readCheckLogs({
          ...base,
          checks: [job(60)],
          failedStepOnly: true,
          filter: "failed",
          tailLines: 80,
        });
        expect(stripped?.log).toBe("##[error]Tests failed");
        for (const banned of ["\uFEFF", "\x1b", stamp]) expect(stripped?.log).not.toContain(banned);

        const [whole] = yield* api.readCheckLogs({
          ...base,
          checks: [job(60)],
          failedStepOnly: false,
          tailLines: 80,
        });
        expect(whole?.log).toBe(
          [
            "##[group]Run setup",
            "✓ leaves a fetched tail",
            "##[group]Run tests",
            "##[error]Tests failed",
            "linked output",
          ].join("\n"),
        );

        const [fallback] = yield* api.readCheckLogs({
          ...base,
          checks: [job(61)],
          failedStepOnly: true,
          tailLines: 80,
        });
        expect(fallback?.log).toBe("no error here");
        expect(fallback?.detail).toBe("No step reports a failure, so this is the job's whole log.");

        const [empty] = yield* api.readCheckLogs({
          ...base,
          checks: [job(62)],
          failedStepOnly: true,
          tailLines: 80,
        });
        expect(empty?.log).toBe("");
        expect(empty?.detail).toBeNull();
      }),
  );

  it.effect("reports activity as truncated when comment pages remain past the page cap", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) => {
        const head = call.kind === "graphql" && call.variables?.["head"] === true;
        return Effect.succeed(
          output(
            encodeJson({
              data: {
                repository: {
                  pullRequest: {
                    ...(head ? { author: null, commits: { nodes: [] } } : {}),
                    comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "c1" } },
                    ...(head ? { reviews: { nodes: [], pageInfo: lastPage } } : {}),
                  },
                },
              },
            }),
          ),
        );
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const activity = yield* cli.getPullRequestActivity(pullRequestInput);

      expect(activity.truncated).toBe(true);
    }),
  );

  it.effect("coalesces concurrent identity verification for the same host and credential", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(() =>
        Effect.yieldNow.pipe(Effect.as(output('{"id":123,"login":"viewer"}'))),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const results = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          cli.getRoutingIdentity({ cwd: "/w", host: "github.identity-flight.test" }),
        ),
        { concurrency: 4 },
      );
      expect(results).toEqual(
        Array.from({ length: 4 }, () => ({ accountId: "123", viewer: "viewer" })),
      );
      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(pathAt(0)).toBe("user");
    }),
  );

  it.effect(
    "lets another identity reader continue when the first verification is interrupted",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        let verifications = 0;
        mockedExecute.mockImplementation(() =>
          Effect.gen(function* () {
            if (++verifications === 1) {
              yield* Deferred.succeed(firstStarted, undefined);
              return yield* Effect.never;
            }
            return output('{"id":123,"login":"viewer"}');
          }),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const input = { cwd: "/w", host: "github.identity-cancel.test" };
        const first = yield* cli.getRoutingIdentity(input).pipe(Effect.forkChild);
        yield* Deferred.await(firstStarted);
        const second = yield* cli.getRoutingIdentity(input).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(first);
        expect(yield* Fiber.join(second)).toEqual({ accountId: "123", viewer: "viewer" });
        expect(verifications).toBe(2);
      }),
  );

  it.effect("reads linked pull requests on one host together, filed back by position", () =>
    Effect.gen(function* () {
      const node = (number: number) => ({
        number,
        title: `Pull request ${number}`,
        url: `https://github.com/acme/web/pull/${number}`,
        author: {
          __typename: "User",
          login: "octocat",
          name: "Octo Cat",
          avatarUrl: "https://avatars.githubusercontent.com/u/1",
        },
        baseRefName: "main",
        ...(number === 7 ? { baseRefOid: "base-7" } : {}),
        headRefName: `feat/${number}`,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        reviewDecision: null,
        latestReviews: {
          nodes: [
            {
              state: "APPROVED",
              isMinimized: false,
              author: { __typename: "User", login: "reviewer" },
            },
          ],
        },
        additions: 12,
        deletions: 3,
        changedFiles: 2,
        updatedAt: "2026-08-24T12:34:56.000Z",
        mergedAt: null,
        closedAt: null,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
        stack: null,
        stackEntry: null,
      });
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            encodeJson({
              data: {
                _0_repository: { pullRequest: node(7) },
                _1_repository: { pullRequest: node(8) },
              },
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const reads = yield* Effect.forEach(
        [7, 8],
        (number) =>
          cli.getPullRequestSummary({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number,
          }),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 millis");
      const [seven, eight] = yield* Fiber.join(reads);

      assert.deepStrictEqual(
        {
          number: seven?.number,
          state: seven?.state,
          headBranch: seven?.headBranch,
          author: seven?.author?.login,
          changedFiles: seven?.changedFiles,
          reviewDecision: seven?.reviewDecision,
          checksState: seven?.checksState,
          mergeability: seven?.mergeability,
        },
        {
          number: 7,
          state: "open",
          headBranch: "feat/7",
          author: "octocat",
          changedFiles: 2,
          reviewDecision: "approved",
          checksState: "passing",
          mergeability: "mergeable",
        },
      );
      assert.strictEqual(eight?.headBranch, "feat/8");
      expect(seven?.baseSha).toBe("base-7");
      expect(eight?.baseSha).toBeUndefined();
      expect(queryAt(0)).toContain("baseRefOid");
      expect(mockedExecute).toHaveBeenCalledOnce();
      expect(queryAt(0)).toContain(
        "_0_repository:repository(owner:$_0_owner name:$_0_name){pullRequest(number:$_0_number)",
      );
      expect(varsAt(0)).toMatchObject({
        _0_owner: "acme",
        _0_name: "web",
        _0_number: 7,
        _0_baseOid: true,
        _1_number: 8,
        _1_baseOid: true,
      });
    }),
  );

  it.effect(
    "fails only the pull request GitHub cannot find, and answers the rest of its batch",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              encodeJson({
                data: {
                  _0_repository: { pullRequest: null },
                  _1_repository: {
                    pullRequest: {
                      number: 8,
                      title: "Still here",
                      url: "https://github.com/acme/web/pull/8",
                      author: null,
                      baseRefName: "main",
                      headRefName: "feat/eight",
                      state: "OPEN",
                      isDraft: false,
                      mergeable: "MERGEABLE",
                      reviewDecision: null,
                      latestReviews: { nodes: [] },
                      additions: 1,
                      deletions: 1,
                      changedFiles: 1,
                      updatedAt: "2026-08-24T12:34:56.000Z",
                      mergedAt: null,
                      closedAt: null,
                      commits: { nodes: [] },
                      stack: null,
                      stackEntry: null,
                    },
                  },
                },
                errors: [
                  {
                    type: "NOT_FOUND",
                    path: ["_0_repository", "pullRequest"],
                    message: "Could not resolve to a PullRequest with the number of 7.",
                  },
                ],
              }),
            ),
          ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

        const reads = yield* Effect.forEach(
          [7, 8],
          (number) =>
            cli
              .getPullRequestSummary({
                cwd: "/w",
                repository: "acme/web",
                host: "github.com",
                number,
              })
              .pipe(Effect.result),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 millis");
        const [seven, eight] = yield* Fiber.join(reads);

        expect(Result.isFailure(seven!) ? seven.failure._tag : null).toBe("GitHubApiNotFoundError");
        expect(Result.isSuccess(eight!) ? eight.success.headBranch : null).toBe("feat/eight");
        expect(mockedExecute).toHaveBeenCalledOnce();
        expect(callAt(0)).toMatchObject({ kind: "graphql", partial: true });
      }),
  );

  it.effect("reads the stack a pull request is in through the stacks preview, on its host", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            encodeJson([
              {
                id: 42,
                number: 3,
                url: "https://api.github.com/repos/acme/web/stacks/3",
                base: { ref: "main" },
                pull_requests: [
                  {
                    number: 6,
                    head: { ref: "feat/one" },
                    state: "closed",
                    merged_at: "2026-09-02",
                  },
                  { number: 7, head: { ref: "feat/two" }, state: "open", merged_at: null },
                ],
              },
            ]),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const stack = yield* cli.getPullRequestStack({
        cwd: "/w",
        repository: "acme/web",
        host: "ghe.example.com",
        number: 7,
      });

      assert.deepStrictEqual(stack, {
        id: "42",
        number: 3,
        url: "https://api.github.com/repos/acme/web/stacks/3",
        base: "main",
        layers: [
          { number: 6, headBranch: "feat/one", state: "merged" },
          { number: 7, headBranch: "feat/two", state: "open" },
        ],
      });
      expect(callAt(0)).toMatchObject({
        kind: "rest",
        host: "ghe.example.com",
        path: "repos/acme/web/stacks?pull_request=7",
      });
    }),
  );

  it.effect("revalidates a polled stack, per credential, so an unchanged one costs no quota", () =>
    Effect.gen(function* () {
      const listing = encodeJson([
        {
          number: 4,
          url: "https://api.github.com/repos/acme/poll/stacks/4",
          base: { ref: "main" },
          pull_requests: [
            { number: 9, head: { ref: "feat/nine" }, state: "open", merged_at: null },
          ],
        },
      ]);
      const read = Effect.flatMap(GitHubPullRequestApi.GitHubPullRequestApi, (cli) =>
        cli.getPullRequestStack({
          cwd: "/w",
          repository: "acme/poll",
          host: "github.com",
          number: 9,
        }),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(listing, false, false, { etag: 'W/"v1"' })),
      );
      const first = yield* read;
      expect(first).not.toBeNull();
      // A poll renews the validator, even when the answer has not changed in over an hour.
      for (const index of [1, 2]) {
        yield* TestClock.adjust("45 minutes");
        mockedExecute.mockReturnValueOnce(Effect.succeed(output("", false, false, {}, 304)));
        expect(yield* read).toBe(first);
        expect(callAt(index)).toMatchObject({ ifNoneMatch: 'W/"v1"' });
      }
      mockedCredential.mockImplementationOnce(() =>
        Effect.succeed({ token: Redacted.make("other"), fingerprint: "github.com:other" }),
      );
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(listing)));
      yield* read;

      expect(callAt(0)).not.toHaveProperty("ifNoneMatch");
      // Another account never revalidates the first account's answer.
      expect(callAt(3)).not.toHaveProperty("ifNoneMatch");
    }),
  );

  it.effect("reads a host that refuses the stacks preview as not stacked", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.fail(
          new GitHubRequestPolicy.GitHubApiNotFoundError({
            host: "github.com",
            operation: "getPullRequestStack",
          }),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const stack = yield* cli.getPullRequestStack({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      assert.isNull(stack);
    }),
  );

  it.effect("does not read a refused credential as an unstacked pull request", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.fail(
          new GitHubRequestPolicy.GitHubApiAuthenticationError({
            host: "github.com",
            operation: "getPullRequestStack",
          }),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.getPullRequestStack({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
        }),
      );

      assert.strictEqual(error._tag, "GitHubApiAuthenticationError");
    }),
  );

  it.effect("preserves transient stack failures instead of reporting no stack", () =>
    Effect.gen(function* () {
      const failure = new GitHubRequestPolicy.GitHubApiResponseError({
        host: "github.com",
        operation: "getPullRequestStack",
        status: 503,
      });
      mockedExecute.mockReturnValueOnce(Effect.fail(failure));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(
        cli.getPullRequestStack({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
        }),
      );
      assert.strictEqual(error, failure);
    }),
  );

  it.effect("keeps review and check verdicts on brief searches without enriching stacks", () =>
    Effect.gen(function* () {
      const [row] = rows(1, 1, () => ({
        checks: "SUCCESS",
        latestReviews: { nodes: [{ state: "APPROVED", isMinimized: false, author: null }] },
      }));
      const nodes = [
        { ...row, mergeable: undefined, labels: undefined, reviewRequests: undefined },
      ];
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            encodeJson({
              data: { search: { pageInfo: lastPage, nodes } },
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "reviewing",
        viewer: "bilal",
        limit: 10,
        brief: true,
      });
      expect(searchOfCall(0)).toContain("review-requested:bilal");
      expect(varsAt(0)).toMatchObject({ brief: true, stats: false, skipReviewRequests: true });
      expect(batch.items).toMatchObject([
        { number: 1, reviewDecision: "approved", checksState: "passing" },
      ]);
      expect(mockedStackMemberships).not.toHaveBeenCalled();
      expect(mockedExecute).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("reports truncation from the extra row, counted before decoding", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequests(11, 1))));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
      });

      expect(varsAt(0)).toMatchObject({ brief: false, stats: true, skipReviewRequests: false });
      assert.strictEqual(batch.items.length, 10);
      assert.isTrue(batch.truncated);
    }),
  );

  it.effect("reports truncation when GitHub repeats a cursor before the page is full", () =>
    Effect.gen(function* () {
      const repeating = output(
        encodeJson({
          data: {
            search: {
              pageInfo: { hasNextPage: true, endCursor: "same" },
              nodes: rows(100, 1),
            },
          },
        }),
      );
      mockedExecute.mockReturnValue(Effect.succeed(repeating));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 250,
      });

      assert.strictEqual(mockedExecute.mock.calls.length, 2);
      assert.isTrue(batch.truncated);
    }),
  );

  /**
   * Lists a repository GitHub will not return, answering credential lookups in turn (the last
   * answer repeats; `undefined` is no credential), and returns the error with the tokens sent.
   */
  const listUnreadableRepository = (
    ...lookups: ReadonlyArray<
      | { readonly token: string; readonly source: GitHubCredentials.GitHubCredentialSource }
      | undefined
    >
  ) => {
    mockedExecute.mockClear();
    let lookup = 0;
    mockedCredential.mockImplementation((host) =>
      Effect.suspend(() => {
        const held = lookups[Math.min(lookup++, lookups.length - 1)];
        return held === undefined
          ? Effect.fail(
              new GitHubRequestPolicy.GitHubApiAuthenticationError({
                host,
                operation: "credential",
              }),
            )
          : Effect.succeed({
              token: Redacted.make(held.token),
              fingerprint: `${host}:${held.token}`,
              source: held.source,
            });
      }),
    );
    route(
      ["PullRequestSearch", { data: { search: { pageInfo: lastPage, nodes: [] } } }],
      [
        "PullRequestList",
        {
          data: { repository: null },
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository"],
              message: "Could not resolve to a Repository with the name 'acme/private'.",
            },
          ],
        },
      ],
    );
    return GitHubPullRequestProvider.make.pipe(
      Effect.flatMap((provider) =>
        Effect.flip(
          provider.listChangeRequests({
            cwd: "/w",
            repository: "acme/private",
            host: "github.com",
            state: "open",
            involvement: "all",
            viewer: "bilal",
            limit: 10,
          }),
        ),
      ),
      Effect.map((error) => ({
        error,
        sentWith: mockedExecute.mock.calls.map(([call]) =>
          call.kind === "graphql" ? call.authorization : undefined,
        ),
      })),
    );
  };

  it.effect("names the credential GitHub would not return a repository to", () =>
    Effect.gen(function* () {
      // The saved token is replaced mid-read; every request still goes out with the one named.
      const saved = yield* listUnreadableRepository(
        { token: "first", source: "settings" },
        { token: "replaced", source: "settings" },
      );
      expect(saved.error.accessHint).toContain("saved GitHub token");
      assert.isAbove(saved.sentWith.length, 1);
      for (const authorization of saved.sentWith) expect(authorization).toContain("first");

      // The policy hands what the app cannot see to the gh login, which GitHub refuses too.
      mockedAppToken.mockReturnValue(Effect.succeedSome("app"));
      const app = { token: "app", source: "app" } as const;
      const gh = { token: "personal", source: "gh" } as const;
      const retried = yield* listUnreadableRepository(app, gh);
      expect(retried.error.accessHint).toContain("gh login");
      expect(retried.sentWith).toEqual(["Bearer app", "Bearer app", "Bearer personal"]);

      // With no gh login when the app is refused, the app made the last request; a login that
      // turns up afterwards is not named.
      const appOnly = yield* listUnreadableRepository(app, undefined, gh);
      assert.isUndefined(appOnly.error.accessHint);
      expect(appOnly.sentWith).toEqual(["Bearer app", "Bearer app"]);
    }),
  );

  it.effect("enriches only the visible fallback rows after filtering and widening", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      const reviewing = (number: number) => ({
        reviewRequests: [{ login: number < 4 ? "somebody-else" : "bilal" }],
      });
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(listedPullRequests(3, 1, reviewing))),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(listedPullRequests(6, 1, reviewing))),
      );
      mockedStackMemberships.mockReturnValueOnce(
        Effect.succeed(
          output(
            encodeJson({
              data: {
                _0_repository: {
                  pullRequest: {
                    stack: { number: 3, size: 2, baseRefName: "main" },
                    stackEntry: { position: 1 },
                  },
                },
                _1_repository: { pullRequest: { stack: null, stackEntry: null } },
              },
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "reviewing",
        viewer: "bilal",
        limit: 2,
      });
      expect(batch.items.map((item) => item.number)).toEqual([4, 5]);
      expect(batch.items[0]?.stack).toEqual({ number: 3, size: 2, base: "main", position: 1 });
      expect(batch.items[1]?.stack).toBeUndefined();
      expect(batch.truncated).toBe(true);
      expect(batch.continues).toBe(false);
      expect(mockedStackMemberships).toHaveBeenCalledTimes(1);
      const membership = mockedStackMemberships.mock.calls[0]?.[0];
      const numbers = Object.entries(
        membership?.kind === "graphql" ? (membership.variables ?? {}) : {},
      )
        .filter(([name]) => name.endsWith("_number"))
        .map(([, number]) => number);
      expect(numbers).toEqual([4, 5]);
    }),
  );

  it.effect("batches membership reads and keeps successful rows when one chunk fails", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequests(27, 1))));
      mockedStackMemberships.mockImplementation((input) =>
        input.kind === "graphql" && Object.values(input.variables ?? {}).includes(26)
          ? Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: "listPullRequestStackMemberships",
                status: 502,
              }),
            )
          : Effect.succeed(
              output(
                encodeJson({
                  data: Object.fromEntries(
                    Object.keys(input.kind === "graphql" ? (input.variables ?? {}) : {})
                      .filter((name) => name.endsWith("_number"))
                      .map((name, index) => [
                        name.replace(/number$/, "repository"),
                        {
                          pullRequest:
                            index === 0
                              ? {
                                  stack: { number: 3, size: 2, baseRefName: "main" },
                                  stackEntry: { position: 1 },
                                }
                              : { stack: null, stackEntry: null },
                        },
                      ]),
                  ),
                }),
              ),
            ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 26,
      });
      expect(batch.items.map((item) => item.number)).toEqual(
        Array.from({ length: 26 }, (_, i) => i + 1),
      );
      expect(batch.items[0]?.stack).toEqual({ number: 3, size: 2, base: "main", position: 1 });
      expect(batch.items[25]?.stack).toBeUndefined();
      expect(batch.truncated).toBe(true);
      expect(batch.continues).toBe(true);
      expect(mockedStackMemberships).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("escapes a backslash before the quote it would otherwise let out", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          call.kind === "graphql" && call.operationName === "PullRequestList"
            ? emptyList()
            : emptySearch(),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        query: String.raw`a\" is:merged`,
      });

      expect(searchOfCall(0)).toBe(
        String.raw`is:pr is:open "a\\\" is:merged" sort:updated-desc repo:acme/web`,
      );
    }),
  );

  it.effect("carries on from the instant the last slice ended on", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output(pullRequests(3, 1))));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 10 },
      });

      expect(searchOfCall(0)).toBe(
        "is:pr is:open updated:<=2026-07-02T00:00:00Z sort:updated-desc repo:acme/web",
      );
      assert.isTrue(batch.continues);
    }),
  );

  it.effect("skips the rows already delivered at a tied boundary before applying the limit", () =>
    Effect.gen(function* () {
      // Twenty pull requests share the boundary instant, then five are older. GitHub's search
      // has no qualifier for a row number, so the boundary always comes back from its start.
      const repository = { nameWithOwner: "acme/web" };
      const tied = rows(20, 1, () => ({ repository }));
      const older = rows(5, 21, () => ({ updatedAt: "2026-07-01T00:00:00Z", repository }));
      mockedExecute.mockImplementation((call) => {
        const variables = call.kind === "graphql" ? (call.variables ?? {}) : {};
        const q = String(variables["q"] ?? "");
        const bound = /updated:<=(\S+)/.exec(q)?.[1];
        const matching = [...tied, ...older].filter(
          (row) => bound === undefined || String(row["updatedAt"]) <= bound,
        );
        const start = variables["after"] == null ? 0 : Number(variables["after"]);
        const end = start + Number(variables["first"]);
        const hasNextPage = end < matching.length;
        return Effect.succeed(
          output(
            encodeJson({
              data: {
                search: {
                  pageInfo: { hasNextPage, endCursor: hasNextPage ? String(end) : null },
                  nodes: matching.slice(start, end),
                },
              },
            }),
          ),
        );
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        cursor: {
          updatedBefore: "2026-07-02T00:00:00Z",
          delivered: 10,
          seenAt: Array.from({ length: 10 }, (_, index) => index + 1),
        },
      });

      expect(batch.items.map((item) => item.number)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);

      // Rows seen earlier that no longer match must not count as skipped, or the rest is lost.
      const moved = { updatedBefore: "2026-07-01T00:00:00Z", delivered: 10 };
      const listedPastMoved = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 3,
        cursor: { ...moved, seenAt: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      });
      expect(listedPastMoved.items.map((item) => item.number)).toEqual([21, 22, 23]);
      expect(listedPastMoved.truncated).toBe(true);
    }),
  );

  it.effect("answers a search that found nothing with nothing, not with the whole repository", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
        query: "fdsfklj",
      });

      assert.strictEqual(batch.items.length, 0);
      assert.strictEqual(mockedExecute.mock.calls.length, 1);
    }),
  );

  it.effect("lists the repository when GitHub's search answers with a bad gateway", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          matches(call, "PullRequestSearch")
            ? output('{"message":"Server Error"}', false, false, {}, 502)
            : output(listedPullRequests(2, 1)),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
      });

      expect(batch.items.map((item) => item.number)).toEqual([1, 2]);
    }),
  );

  it.effect("fails a text search GitHub answers with a bad gateway, not with unfiltered rows", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          matches(call, "PullRequestSearch")
            ? output('{"message":"Server Error"}', false, false, {}, 502)
            : output(listedPullRequests(2, 1)),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.listPullRequests({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          state: "open",
          involvement: "all",
          viewer: "bilal",
          limit: 10,
          query: "flaky",
        }),
      );

      expect(error).toMatchObject({ _tag: "GitHubApiResponseError", status: 502 });
      assert.isFalse(mockedExecute.mock.calls.some(([call]) => matches(call, "PullRequestList")));
    }),
  );

  it.effect("keeps state and involvement filters on the search-free fallback", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            listedPullRequests(5, 1, (number) => ({
              mergeable: undefined,
              labels: undefined,
              state: number === 4 ? "OPEN" : "CLOSED",
              ...(number === 3 ? { mergedAt: "2026-07-03T00:00:00Z" } : {}),
              reviewRequests:
                number === 2
                  ? [{ slug: "platform", name: "Platform" }]
                  : [{ login: number === 5 ? "other" : "bilal" }],
            })),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "closed",
        involvement: "reviewing",
        viewer: "bilal",
        limit: 10,
        brief: true,
      });

      expect(batch.items.map((item) => item.number)).toEqual([1, 2]);
      expect(searchOfCall(1)).toBeUndefined();
      expect(varsAt(1)).toMatchObject({ brief: true, stats: false, skipReviewRequests: false });
      expect(mockedStackMemberships).not.toHaveBeenCalled();
      assert.isFalse(batch.continues);
    }),
  );

  it.effect("filters authors on brief repository rows without requesting reviewers", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      const nodes = rows(2, 1, (number) => ({
        author: {
          __typename: "User",
          login: number === 1 ? "other" : "Bilal",
          name: null,
          avatarUrl: "https://example.com/avatar",
        },
      })).map((row) => ({
        ...row,
        labels: undefined,
        mergeable: undefined,
        reviewRequests: undefined,
      }));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            encodeJson({
              data: { repository: { pullRequests: { pageInfo: lastPage, nodes } } },
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "authored",
        viewer: "bilal",
        limit: 10,
        brief: true,
      });
      expect(searchOfCall(0)).toContain("author:bilal");
      expect(varsAt(1)).toMatchObject({ brief: true, stats: false, skipReviewRequests: true });
      expect(batch.items.map((item) => item.number)).toEqual([2]);
    }),
  );

  it.effect("grows the search-free fallback until it fills the filtered page", () =>
    Effect.gen(function* () {
      const unrelated = () => ({ reviewRequests: [{ login: "somebody-else" }] });
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(listedPullRequests(3, 1, unrelated))),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            listedPullRequests(4, 1, (number) =>
              number === 4 ? { reviewRequests: [{ login: "bilal" }] } : unrelated(),
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const batch = yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        state: "open",
        involvement: "reviewing",
        viewer: "bilal",
        limit: 2,
      });

      expect(batch.items.map((item) => item.number)).toEqual([4]);
      expect(varsAt(1)["first"]).toBe(3);
      expect(varsAt(2)["first"]).toBe(6);
      assert.isFalse(batch.truncated);
    }),
  );

  const actionState = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
    data: {
      repository: {
        pullRequest: {
          id: "PR_7",
          headRefOid: "abc123",
          isMergeQueueEnabled: false,
          mergeStateStatus: "BLOCKED",
          baseRef: { compare: { behindBy: 2 } },
          ...pullRequest,
        },
      },
    },
  });
  const mergeMessage = (body: string, isMergeQueueEnabled = false) => ({
    data: {
      repository: {
        pullRequest: { isMergeQueueEnabled, headRefOid: "abc123", viewerMergeBodyText: body },
      },
    },
  });

  it.effect.each([
    { queued: false, field: "mergePullRequest", state: "MERGED", autoMergeRequest: null },
    {
      queued: true,
      field: "enablePullRequestAutoMerge",
      state: "OPEN",
      autoMergeRequest: { mergeMethod: "MERGE" },
    },
  ] as const)(
    "returns the pull request from GitHub's $field reply",
    ({ queued, field, state, autoMergeRequest }) =>
      Effect.gen(function* () {
        const mergedAt = state === "MERGED" ? "2026-10-27T11:59:00Z" : null;
        route(
          ["query PullRequestActionState", actionState({ isMergeQueueEnabled: queued })],
          [
            field + "(",
            {
              data: {
                [field]: {
                  pullRequest: {
                    number: 7,
                    title: "Pull request 7",
                    url: "https://github.com/acme/web/pull/7",
                    headRefName: "feat/page",
                    baseRefName: "main",
                    state,
                    isDraft: false,
                    updatedAt: "2026-10-27T12:00:00Z",
                    mergedAt,
                    closedAt: mergedAt,
                    headRefOid: "response-head",
                    author: { __typename: "User", login: "alice", avatarUrl: "", name: null },
                    autoMergeRequest,
                  },
                },
              },
            },
          ],
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        expect(yield* cli.runPullRequestAction({ ...pullRequestInput, action: "merge" })).toEqual({
          number: 7,
          title: "Pull request 7",
          url: "https://github.com/acme/web/pull/7",
          headBranch: "feat/page",
          baseBranch: "main",
          state: state.toLowerCase(),
          isDraft: false,
          updatedAt: "2026-10-27T12:00:00Z",
          mergedAt,
          closedAt: mergedAt,
          author: { login: "alice", name: null, avatarUrl: null },
          headSha: "response-head",
          autoMergeEnabled: queued,
          ...(queued ? { autoMergeMethod: "merge" } : {}),
        });
        // Only updating the branch needs the comparison.
        expect(variablesOf("PullRequestActionState")).toMatchObject([{ comparison: false }]);
        // The action-state read and the mutation; no re-read of the pull request.
        expect(mockedExecute).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("succeeds without a summary when GitHub's merge reply does not decode", () =>
    Effect.gen(function* () {
      route(
        ["query PullRequestActionState", actionState({ isMergeQueueEnabled: false })],
        [
          "mergePullRequest(",
          { data: { mergePullRequest: { pullRequest: { state: "MERGING" } } } },
        ],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      expect(
        yield* cli.runPullRequestAction({ ...pullRequestInput, action: "merge" }),
      ).toBeUndefined();
    }),
  );

  it.effect.each([
    {
      description: "base-only write",
      basePermission: "WRITE",
      sourcePermission: "READ",
      headRef: { id: "REF" },
      expected: false,
      actionAllowed: false,
    },
    {
      description: "source-only write",
      basePermission: "READ",
      sourcePermission: "WRITE",
      headRef: { id: "REF" },
      expected: true,
      actionAllowed: true,
    },
    {
      description: "a deleted branch",
      basePermission: "READ",
      sourcePermission: "WRITE",
      headRef: null,
      expected: false,
      actionAllowed: true,
    },
    {
      description: "an unavailable source repository",
      basePermission: "WRITE",
      sourcePermission: null,
      headRef: { id: "REF" },
      expected: false,
      actionAllowed: false,
    },
  ])(
    "uses source branch access in both permission reads for $description",
    ({ basePermission, sourcePermission, headRef, expected, actionAllowed }) =>
      Effect.gen(function* () {
        const answer = coreResponse({
          headRepository:
            sourcePermission === null
              ? null
              : { nameWithOwner: "acme/web", viewerPermission: sourcePermission },
          headRef,
        });
        answer.data.repository.viewerPermission = basePermission;
        mockedExecute.mockReturnValue(Effect.succeed(output(encodeJson(answer))));
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
        expect((yield* cli.getViewerAccess(input)).canDeleteBranch).toBe(actionAllowed);
        expect((yield* cli.getPullRequestDetail(input)).viewerAccess.canDeleteBranch).toBe(
          expected,
        );
        expect(variablesOf("ViewerPermissions")).toHaveLength(1);
        expect(variablesOf("query PullRequestOverview")).toHaveLength(1);
        expect(variablesOf("query PullRequestCore")).toEqual([]);
      }),
  );

  it.effect("preserves the actual source fork name in provider detail", () =>
    Effect.gen(function* () {
      const answer = coreResponse({
        state: "MERGED",
        isCrossRepository: true,
        headRepository: { nameWithOwner: "contributor/web-fork", viewerPermission: "WRITE" },
        headRef: { id: "REF" },
      });
      mockedExecute.mockReturnValue(Effect.succeed(output(encodeJson(answer))));
      const provider = yield* GitHubPullRequestProvider.make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(detail.headRepositoryNameWithOwner).toBe("contributor/web-fork");
      expect(detail.viewerPermissions.actions).toContain("delete-branch");
      expect(queryAt(0)).toContain("headRepository{nameWithOwner viewerPermission}");
    }),
  );

  const branchToDelete = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
    data: {
      repository: {
        pullRequest: {
          state: "MERGED",
          headRefName: "feat/delete",
          baseRefName: "main",
          headRefOid: "abc123",
          headRepository: { id: "FORK_REPO" },
          ...pullRequest,
        },
      },
    },
  });
  const sourceBranch = (repository: Readonly<Record<string, unknown>> = {}) => ({
    data: {
      node: {
        __typename: "Repository",
        defaultBranchRef: { name: "main" },
        ref: { target: { __typename: "Commit", oid: "abc123" } },
        ...repository,
      },
    },
  });

  it.effect.each(["MERGED", "CLOSED"])("deletes the exact remote fork branch of a %s PR", (state) =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete({ state })],
        ["PullRequestSourceBranch", sourceBranch()],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.enterprise.test",
        number: 7,
        action: "delete-branch",
      });
      expect(variablesOf("PullRequestBranchToDelete")).toEqual([
        { owner: "acme", name: "web", number: 7 },
      ]);
      expect(variablesOf("PullRequestSourceBranch")).toEqual([
        { repositoryId: "FORK_REPO", ref: "refs/heads/feat/delete" },
      ]);
      expect(variablesOf("updateRefs(")).toEqual([
        {
          input: {
            repositoryId: "FORK_REPO",
            refUpdates: [
              {
                name: "refs/heads/feat/delete",
                beforeOid: "abc123",
                afterOid: "0000000000000000000000000000000000000000",
              },
            ],
          },
        },
      ]);
      expect(mockedExecute.mock.calls.at(-1)?.[0].host).toBe("github.enterprise.test");
      expect(variablesOf("mergePullRequest(")).toEqual([]);
      expect(variablesOf("closePullRequest(")).toEqual([]);
    }),
  );

  it.effect.each([
    { description: "an open PR", head: { state: "OPEN" }, source: {} },
    { description: "the base branch", head: { headRefName: "main" }, source: {} },
    {
      description: "the default branch",
      head: {},
      source: { defaultBranchRef: { name: "feat/delete" } },
    },
    {
      description: "a changed branch",
      head: {},
      source: { ref: { target: { __typename: "Commit", oid: "new-commit" } } },
    },
  ])("refuses to delete $description", ({ head, source }) =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete(head)],
        [
          "PullRequestSourceBranch",
          source === null ? { data: { node: null } } : sourceBranch(source),
        ],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(
        cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "delete-branch",
        }),
      );
      expect(error._tag).toBe("GitHubBranchDeletionRefusedError");
      expect(variablesOf("updateRefs(")).toEqual([]);
    }),
  );

  it.effect("accepts an already deleted source branch", () =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete()],
        ["PullRequestSourceBranch", sourceBranch({ ref: null })],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "delete-branch",
      });
      expect(variablesOf("updateRefs(")).toEqual([]);
    }),
  );

  it.effect("keeps the source branch when GitHub refuses deletion", () =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete()],
        ["PullRequestSourceBranch", sourceBranch()],
      );
      const answer = mockedExecute.getMockImplementation()!;
      mockedExecute.mockImplementation((call) =>
        call.kind === "graphql" && call.query.includes("updateRefs(")
          ? Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: call.host,
                operation: call.operation,
                status: 422,
              }),
            )
          : answer(call),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(
        cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "delete-branch",
        }),
      );
      expect(error._tag).toBe("GitHubApiResponseError");
      expect(variablesOf("mergePullRequest(")).toEqual([]);
      expect(variablesOf("closePullRequest(")).toEqual([]);
    }),
  );

  it.effect("arms and cancels auto-merge for a stack through the pinned layer", () =>
    Effect.gen(function* () {
      route(
        [
          "stacks?pull_request=7",
          [
            {
              number: 3,
              url: "https://api.github.com/repos/acme/web/stacks/3",
              base: { ref: "main" },
              pull_requests: [
                { number: 6, head: { ref: "one", sha: "aaa" }, state: "open", draft: false },
                { number: 7, head: { ref: "two", sha: "bbb" }, state: "open", draft: false },
              ],
            },
          ],
        ],
        ["PullRequestNodeId", { data: { repository: { pullRequest: { id: "PR_7" } } } }],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const target = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
      yield* cli.runPullRequestAction({
        ...target,
        action: "enable-auto-merge",
        mergeMethod: "squash",
        stackNumber: 3,
        expectedStackHeads: [
          { number: 6, headSha: "aaa" },
          { number: 7, headSha: "bbb" },
        ],
      });
      yield* cli.runPullRequestAction({ ...target, action: "disable-auto-merge", stackNumber: 3 });
      expect(variablesOf("enablePullRequestAutoMerge(")).toEqual([
        {
          input: {
            pullRequestId: "PR_7",
            mergeMethod: "SQUASH",
            expectedHeadOid: "bbb",
            includeStack: true,
          },
        },
      ]);
      expect(variablesOf("DisableStackAutoMerge")).toEqual([{ pullRequestId: "PR_7" }]);
      expect(restCallsTo("merge-async")).toEqual([]);
    }),
  );

  it.effect("merges a stack that is already mergeable instead of arming auto-merge", () =>
    Effect.gen(function* () {
      route(
        [
          "stacks?pull_request=7",
          [
            {
              number: 3,
              url: "https://api.github.com/repos/acme/web/stacks/3",
              base: { ref: "main" },
              pull_requests: [
                { number: 7, head: { ref: "two", sha: "bbb" }, state: "open", draft: false },
              ],
            },
          ],
        ],
        ["PullRequestNodeId", { data: { repository: { pullRequest: { id: "PR_7" } } } }],
        [
          "enablePullRequestAutoMerge(",
          {
            data: { enablePullRequestAutoMerge: null },
            errors: [
              {
                type: "UNPROCESSABLE",
                message:
                  "Auto-merge is not needed because all requested pull requests are already mergeable",
              },
            ],
          },
        ],
        ["merge-async", { status: "merged", details: {} }],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "enable-auto-merge",
        mergeMethod: "squash",
        stackNumber: 3,
        expectedStackHeads: [{ number: 7, headSha: "bbb" }],
      });
      expect(restCallsTo("merge-async")).toMatchObject([
        { method: "PUT", body: { merge_method: "squash", sha: "bbb" } },
      ]);
    }),
  );

  it.effect.each(["merge", "enable-auto-merge"] as const)(
    "removes agent credits from the proposed message for %s",
    (action) =>
      Effect.gen(function* () {
        route(
          [
            "query PullRequestMergeMessage",
            mergeMessage(
              "Details\n\nCo-authored-by: Alice <alice@example.com>\nCo-authored-by: Claude <noreply@anthropic.com>",
            ),
          ],
          ["query PullRequestActionState", actionState()],
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        yield* cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action,
          mergeMethod: "squash",
          removeAgentCreditsOnMerge: true,
        });
        expect(variablesOf("query PullRequestMergeMessage")[0]?.["method"]).toBe("SQUASH");
        expect(
          variablesOf(action === "merge" ? "mergePullRequest(" : "enablePullRequestAutoMerge("),
        ).toEqual([
          {
            input: {
              pullRequestId: "PR_7",
              mergeMethod: "SQUASH",
              expectedHeadOid: "abc123",
              commitBody: "Details\n\nCo-authored-by: Alice <alice@example.com>",
            },
          },
        ]);
      }),
  );

  it.effect.each([
    {
      description: "an unchanged message",
      body: "Details\n\nCo-authored-by: Alice <alice@example.com>",
      queued: false,
    },
    {
      description: "a merge queue",
      body: "Co-authored-by: Claude <noreply@anthropic.com>",
      queued: true,
    },
  ] as const)("keeps GitHub's default message for $description", ({ body, queued }) =>
    Effect.gen(function* () {
      route(
        ["query PullRequestMergeMessage", mergeMessage(body, queued)],
        ["query PullRequestActionState", actionState({ isMergeQueueEnabled: queued })],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "merge",
        removeAgentCreditsOnMerge: true,
      });
      expect(variablesOf("query PullRequestMergeMessage")[0]?.["method"]).toBe("MERGE");
      expect(variablesOf(queued ? "enablePullRequestAutoMerge(" : "mergePullRequest(")).toEqual([
        { input: { pullRequestId: "PR_7", mergeMethod: "MERGE" } },
      ]);
    }),
  );

  it.effect("passes an explicitly empty body when the proposed message only credits an agent", () =>
    Effect.gen(function* () {
      route(
        [
          "query PullRequestMergeMessage",
          mergeMessage("Co-authored-by: Claude <noreply@anthropic.com>"),
        ],
        ["query PullRequestActionState", actionState()],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "merge",
        removeAgentCreditsOnMerge: true,
      });
      expect(variablesOf("mergePullRequest(")).toEqual([
        {
          input: {
            pullRequestId: "PR_7",
            mergeMethod: "MERGE",
            expectedHeadOid: "abc123",
            commitBody: "",
          },
        },
      ]);
    }),
  );

  it.effect("refuses to merge when the proposed message cannot be read", () =>
    Effect.gen(function* () {
      route(
        ["query PullRequestMergeMessage", { data: { repository: { pullRequest: null } } }],
        ["query PullRequestActionState", actionState()],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const result = yield* Effect.result(
        cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "merge",
          removeAgentCreditsOnMerge: true,
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(variablesOf("mergePullRequest(")).toEqual([]);
    }),
  );

  it.effect.each([
    { action: "merge", mutation: "mergePullRequest(" },
    { action: "update-branch", mutation: "updatePullRequestBranch(" },
  ] as const)("runs $action on a pull request GitHub has no pull ref for", ({ action, mutation }) =>
    Effect.gen(function* () {
      route([
        "query PullRequestActionState",
        { ...actionState({ baseRef: { compare: null } }), errors: [unresolvedPullRef] },
      ]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.runPullRequestAction({ ...pullRequestInput, action });

      expect(variablesOf("query PullRequestActionState")).toMatchObject([
        { comparison: action === "update-branch" },
      ]);
      expect(variablesOf(mutation)).toHaveLength(1);
    }),
  );

  it.effect("merges at once when auto-merge is asked of a pull request that is ready now", () =>
    Effect.gen(function* () {
      route(["query PullRequestActionState", actionState({ mergeStateStatus: "CLEAN" })]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "enable-auto-merge",
        mergeMethod: "squash",
      });

      expect(variablesOf("mergePullRequest(")).toEqual([
        { input: { pullRequestId: "PR_7", mergeMethod: "SQUASH" } },
      ]);
      expect(variablesOf("enablePullRequestAutoMerge(")).toEqual([]);
    }),
  );

  it.effect.each([true, false])(
    "finds and approves waiting workflows (fork: %s)",
    (isCrossRepository) =>
      Effect.gen(function* () {
        workflowApprovalRoutes(
          () => workflowApprovalDetail("abc123", isCrossRepository),
          heads([7], isCrossRepository),
          workflowRuns([10, 11, 12]),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

        yield* cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "approve-workflows",
        });

        expect(variablesOf("PullRequestHeads")).toHaveLength(3);
        expect(variablesOf("PullRequestHeads")[0]).toEqual({
          owner: "acme",
          name: "web",
          head: "feat/page",
        });
        expect(restCallsTo("actions/runs?")[0]?.path).toBe(
          "repos/acme/web/actions/runs?head_sha=abc123&branch=feat%2Fpage&event=pull_request&status=action_required&per_page=100&page=1",
        );
        expect(restCallsTo("/approve").map((call) => [call.method, call.path])).toEqual([
          ["POST", "repos/acme/web/actions/runs/10/approve"],
          ["POST", "repos/acme/web/actions/runs/11/approve"],
        ]);
        assert.strictEqual(restCallsTo("actions/runs?").length, 3);
      }),
  );

  it.effect.each([
    { label: "empty fork", pullRequests: [], isCrossRepository: true },
    { label: "empty same repository", pullRequests: [], isCrossRepository: false },
    { label: "missing fork", pullRequests: undefined, isCrossRepository: true },
    { label: "missing same repository", pullRequests: undefined, isCrossRepository: false },
  ])("handles $label workflow PR associations", ({ pullRequests, isCrossRepository }) =>
    Effect.gen(function* () {
      workflowApprovalRoutes(
        () => workflowApprovalDetail("abc123", isCrossRepository),
        heads([7], isCrossRepository),
        {
          workflow_runs: [{ ...workflowRuns([10]).workflow_runs[0], pull_requests: pullRequests }],
        },
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const result = yield* Effect.result(
        cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "approve-workflows",
        }),
      );
      expect(result._tag).toBe(isCrossRepository ? "Success" : "Failure");
      expect(restCallsTo("/approve").map((call) => call.path)).toEqual(
        isCrossRepository ? ["repos/acme/web/actions/runs/10/approve"] : [],
      );
    }),
  );

  it.effect("rechecks workflow PR association before approving", () =>
    Effect.gen(function* () {
      let runReads = 0;
      mockedExecute.mockImplementation((call) => {
        const answer =
          call.kind === "rest"
            ? {
                workflow_runs: [
                  {
                    ...workflowRuns([10]).workflow_runs[0],
                    pull_requests: [{ number: ++runReads === 1 ? 7 : 8 }],
                  },
                ],
              }
            : call.operationName === "PullRequestHeads"
              ? heads([7])
              : workflowApprovalDetail();
        return Effect.succeed(output(encodeJson(answer)));
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        action: "approve-workflows",
      });
      expect(runReads).toBe(2);
      expect(restCallsTo("/approve")).toEqual([]);
    }),
  );

  it.effect("revalidates same-repository workflow changes without a new head", () =>
    Effect.gen(function* () {
      const sha = "a".repeat(40);
      let runsChanged = false;
      let expectedRuns = 0;
      let checkRunsVersion = 0;
      let reads = 0;
      let lastKnownRuns: ReadonlyArray<unknown> | undefined;
      mockedExecute.mockImplementation((call) => {
        if (call.kind !== "rest") return Effect.die("Expected REST");
        const isRuns = call.path.includes("actions/runs?");
        const isCheckRuns = call.path.includes("/check-runs?");
        const changed = (isRuns && runsChanged) || (isCheckRuns && checkRunsVersion > 0);
        if (call.ifNoneMatch && !changed) return Effect.succeed(output("", false, false, {}, 304));
        const body = call.path.endsWith("/pulls/7")
          ? { head: { sha, repo: { id: 1 } }, base: { repo: { id: 1 } } }
          : isRuns
            ? { workflow_runs: runsChanged ? workflowRuns([10]).workflow_runs : [] }
            : {};
        const etag = isCheckRuns ? `checks-${checkRunsVersion}` : changed ? "new" : "old";
        return Effect.succeed(output(encodeJson(body), false, false, { etag }));
      });
      const revalidate = yield* makeChecksRevalidator;
      const read = Effect.gen(function* () {
        reads++;
        const known = yield* KnownWorkflowRuns;
        lastKnownRuns = known?.runs;
        expect(known?.runs.length ?? 0).toBe(expectedRuns);
        return {
          state: "open" as const,
          checks: [],
          headSha: sha,
          workflowApprovalsRequired: known?.runs.length ?? 0,
        };
      });
      yield* revalidate(pullRequestInput, read);
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(1);
      runsChanged = true;
      expectedRuns = 1;
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(2);
      const cachedRun = lastKnownRuns?.[0];
      expect(cachedRun).toBeDefined();
      runsChanged = false;
      checkRunsVersion = 1;
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(3);
      expect(lastKnownRuns?.[0]).toBe(cachedRun);
    }).pipe(
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
        host: "github.com",
        token: Redacted.make("token"),
        credentialFingerprint: "same-repository-cache",
      }),
    ),
  );

  it.effect("counts revalidated runs that wait on a maintainer as GitHub reports them", () =>
    Effect.gen(function* () {
      workflowApprovalRoutes(() => workflowApprovalDetail(), heads([7]), workflowRuns([]));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const runs = yield* cli
        .listWorkflowRunsRequiringApproval({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          headSha: "abc123",
          headBranch: "feat/page",
          headRepositoryOwner: "octocat",
          isCrossRepository: true,
        })
        .pipe(
          Effect.provideService(KnownWorkflowRuns, {
            headSha: "abc123",
            runs: [
              {
                id: 10,
                status: "completed",
                conclusion: "action_required",
                head_branch: "feat/page",
                pull_requests: [{ number: 7 }],
              },
              {
                id: 12,
                status: "completed",
                conclusion: "action_required",
                head_branch: "feat/page",
                pull_requests: [{ number: 8 }],
              },
              { id: 11, status: "completed", conclusion: "success", head_branch: "feat/page" },
            ],
          }),
        );

      expect(runs.map((run) => run.id)).toEqual([10]);
      assert.strictEqual(restCallsTo("actions/runs?").length, 0);
    }),
  );

  it.effect.each([true, false])(
    "refuses a stale workflow approval after the head changes (fork: %s)",
    (isCrossRepository) =>
      Effect.gen(function* () {
        let detailReads = 0;
        workflowApprovalRoutes(
          (document) => {
            if (document === "PullRequestOverview") detailReads += 1;
            return workflowApprovalDetail(
              detailReads === 1 ? "abc123" : "def456",
              isCrossRepository,
            );
          },
          heads([7], isCrossRepository),
          workflowRuns([10]),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

        const error = yield* Effect.flip(
          cli.runPullRequestAction({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
            action: "approve-workflows",
          }),
        );

        expect(error).toMatchObject({
          _tag: "GitHubWorkflowApprovalHeadChangedError",
          number: 7,
        });
        assert.strictEqual(detailReads, 2);
        expect(restCallsTo("/approve")).toEqual([]);
      }),
  );

  it.effect("skips head lookups when neither REST nor known runs need approval for this PR", () =>
    Effect.gen(function* () {
      workflowApprovalRoutes(() => workflowApprovalDetail(), heads([7]), workflowRuns([]));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = cli.listWorkflowRunsRequiringApproval(workflowApprovalInput);

      expect(yield* read).toEqual([]);
      expect(
        yield* read.pipe(
          Effect.provideService(KnownWorkflowRuns, {
            headSha: "abc123",
            runs: [
              { id: 10, status: "completed", conclusion: "success", head_branch: "feat/page" },
              {
                id: 12,
                status: "action_required",
                head_branch: "feat/page",
                pull_requests: [{ number: 8 }],
              },
            ],
          }),
        ),
      ).toEqual([]);

      expect(restCallsTo("actions/runs?")).toHaveLength(1);
      expect(variablesOf("PullRequestHeads")).toEqual([]);
    }),
  );

  it.effect(
    "reserves workflow head lookups for interactive callers when GraphQL quota is low",
    () =>
      Effect.gen(function* () {
        workflowApprovalRoutes(() => workflowApprovalDetail(), heads([7]), workflowRuns([10]));
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const quota = yield* GitHubQuota.GitHubQuota;
        yield* quota.observe(workflowApprovalInput.host, graphqlQuota(100));
        const read = cli.listWorkflowRunsRequiringApproval(workflowApprovalInput);

        expect((yield* Effect.flip(read))._tag).toBe("SourceControlRateLimitPausedError");
        expect(variablesOf("PullRequestHeads")).toEqual([]);

        const runs = yield* read.pipe(
          Effect.provideService(SourceControlRateLimit.Interactive, true),
        );
        expect(runs.map((run) => run.id)).toEqual([10]);
        expect(variablesOf("PullRequestHeads")).toHaveLength(1);
      }).pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "workflow-approval")),
  );

  it.effect(
    "finds queued workflows after a full page of completed runs and refuses incomplete lists",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const input = { cwd: "/w", repository: "acme/web", host: "github.com", headSha: "abc123" };
        const completed = Array.from({ length: 100 }, (_, id) => ({ id, status: "completed" }));
        let repeated = false;
        mockedExecute.mockImplementation((call) =>
          Effect.succeed(
            output(
              encodeJson({
                total_count: 101,
                workflow_runs:
                  call.kind === "rest" && call.path.endsWith("&page=2")
                    ? [{ id: repeated ? 99 : 100, status: "queued" }]
                    : completed,
              }),
            ),
          ),
        );
        expect(yield* cli.listUnfinishedWorkflowRuns(input)).toMatchObject([{ id: 100 }]);
        repeated = true;
        expect((yield* Effect.flip(cli.listUnfinishedWorkflowRuns(input)))._tag).toBe(
          "GitHubPullRequestReadError",
        );
        mockedExecute.mockImplementation(() =>
          Effect.succeed(
            output(
              encodeJson({
                total_count: 1001,
                workflow_runs: completed,
              }),
            ),
          ),
        );
        expect((yield* Effect.flip(cli.listUnfinishedWorkflowRuns(input)))._tag).toBe(
          "GitHubPullRequestReadError",
        );
      }),
  );

  describe("revalidated reads under the app sign-in", () => {
    const input = { cwd: "/w", repository: "acme/web", host: "github.com", headSha: "abc123" };
    const held = (token: string, source: GitHubCredentials.GitHubCredentialSource) => ({
      token: Redacted.make(token),
      fingerprint: `github.com:${token}`,
      source,
    });
    const notFound = new GitHubRequestPolicy.GitHubApiNotFoundError({
      host: "github.com",
      operation: "runs",
    });
    const refused = (status: number, message: string) =>
      new GitHubRequestPolicy.GitHubApiResponseError({
        host: "github.com",
        operation: "runs",
        status,
        githubErrors: [message],
      });
    /** Answers the app with `refusal` and `gh` with one run, revalidated by its etag. */
    const refuseApp = (refusal: GitHubRequestPolicy.GitHubApiError) => {
      const sent: Array<readonly [string | undefined, string | undefined]> = [];
      mockedExecute.mockImplementation((call) =>
        Effect.gen(function* () {
          const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
          const etag = call.kind === "rest" ? call.ifNoneMatch : undefined;
          sent.push([pinned?.source, etag]);
          if (pinned?.source === "app") return yield* refusal;
          return etag === "personal"
            ? output("", false, false, {}, 304)
            : output(
                encodeJson({ workflow_runs: [{ id: 1, name: "CI", status: "queued" }] }),
                false,
                false,
                { etag: "personal" },
              );
        }),
      );
      return sent;
    };

    it.effect.each([
      { name: "not found", refusal: notFound },
      { name: "no permission", refusal: refused(403, "Resource not accessible by integration") },
    ])("falls back to the user's credential on $name, with its own validator", ({ refusal }) =>
      Effect.gen(function* () {
        mockedCredential.mockImplementation((_host, options) =>
          Effect.succeed(options?.personal === true ? held("gh", "gh") : held("app", "app")),
        );
        const sent = refuseApp(refusal);
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const first = yield* cli.listUnfinishedWorkflowRuns(input);
        expect(first.map((run) => run.id)).toEqual([1]);
        expect(yield* cli.listUnfinishedWorkflowRuns(input)).toEqual(first);
        expect(sent).toEqual([
          ["app", undefined],
          ["gh", undefined],
          ["app", undefined],
          ["gh", "personal"],
        ]);
      }),
    );

    it.effect("reports the app's own refusal when no other credential can answer", () =>
      Effect.gen(function* () {
        const sent = refuseApp(notFound);
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        mockedCredential.mockImplementation((host, options) =>
          options?.personal === true
            ? Effect.fail(new GitHubCredentials.GitHubCliMissingError({ host }))
            : Effect.succeed(held("app", "app")),
        );
        expect(yield* Effect.flip(cli.listUnfinishedWorkflowRuns(input))).toBe(notFound);
        // A caller that pinned the app credential is handed the same one, so nothing is resent.
        mockedCredential.mockImplementation(() => Effect.succeed(held("app", "app")));
        expect(yield* Effect.flip(cli.listUnfinishedWorkflowRuns(input))).toBe(notFound);
        expect(sent).toHaveLength(2);
      }),
    );

    it.effect("keeps a failure that is not the app's reach", () =>
      Effect.gen(function* () {
        mockedCredential.mockImplementation((_host, options) =>
          Effect.succeed(options?.personal === true ? held("gh", "gh") : held("app", "app")),
        );
        const failure = refused(500, "Server error");
        const sent = refuseApp(failure);
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        expect(yield* Effect.flip(cli.listUnfinishedWorkflowRuns(input))).toBe(failure);
        expect(sent).toHaveLength(1);
      }),
    );
  });

  it.effect("lists only the head's workflow runs that have not finished", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(() =>
        Effect.succeed(
          output(
            encodeJson({
              workflow_runs: ["queued", "in_progress", "completed", "action_required", null].map(
                (status, index) => ({ id: index, name: `${status}`, html_url: null, status }),
              ),
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const runs = yield* cli.listUnfinishedWorkflowRuns({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        headSha: "abc123",
      });

      expect(restCallsTo("actions/runs?")[0]?.path).toBe(
        "repos/acme/web/actions/runs?head_sha=abc123&per_page=100",
      );
      expect(runs).toEqual([
        { pullRequestNumbers: [], id: 0, name: "queued", url: null },
        { pullRequestNumbers: [], id: 1, name: "in_progress", url: null },
      ]);
    }),
  );

  it.effect.each([true, false])(
    "refuses ambiguous workflow approval (fork: %s)",
    (isCrossRepository) =>
      Effect.gen(function* () {
        workflowApprovalRoutes(
          () => workflowApprovalDetail("abc123", isCrossRepository),
          heads([7, 8], isCrossRepository),
          workflowRuns([10]),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

        const error = yield* Effect.flip(
          cli.listWorkflowRunsRequiringApproval({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
            headSha: "abc123",
            headBranch: "feat/page",
            headRepositoryOwner: isCrossRepository ? "octocat" : "acme",
            isCrossRepository,
          }),
        );

        expect(error).toMatchObject({
          _tag: "GitHubWorkflowApprovalRefusedError",
          reason: "head-not-unique",
          number: 7,
          observedCount: 2,
          limit: 1_000,
        });
        expect(error.message).toContain("instead of uniquely matching #7");
      }),
  );

  it.effect("refuses workflow approval when the head list stops before its end", () =>
    Effect.gen(function* () {
      const repeating = heads([7]);
      repeating.data.repository.pullRequests.pageInfo = {
        hasNextPage: true,
        endCursor: "same",
      } as never;
      workflowApprovalRoutes(() => workflowApprovalDetail(), repeating, workflowRuns([10]));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.listWorkflowRunsRequiringApproval({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          headSha: "abc123",
          headBranch: "feat/page",
          headRepositoryOwner: "octocat",
          isCrossRepository: true,
        }),
      );

      expect(error).toMatchObject({
        _tag: "GitHubWorkflowApprovalRefusedError",
        reason: "head-list-truncated",
      });
    }),
  );

  it.effect("refuses workflow approval when GitHub omits the head repository", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            encodeJson(
              coreResponse({
                number: 7,
                title: "Pull request 7",
                url: "https://github.com/acme/web/pull/7",
                headRefName: "feat/page",
                headRefOid: "abc123",
                isCrossRepository: true,
                headRepositoryOwner: null,
                baseRefName: "main",
                createdAt: "2026-07-01T00:00:00Z",
                updatedAt: "2026-07-02T00:00:00Z",
              }),
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.runPullRequestAction({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          action: "approve-workflows",
        }),
      );

      expect(error).toMatchObject({
        _tag: "GitHubWorkflowApprovalHeadUnavailableError",
        number: 7,
      });
      expect(mockedExecute).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("surfaces a workflow run list beyond the safe approval bound", () =>
    Effect.gen(function* () {
      let runPages = 0;
      mockedExecute.mockImplementation((call) => {
        if (call.kind === "graphql") return Effect.succeed(output(encodeJson(heads([7]))));
        const page = runPages++;
        return Effect.succeed(
          output(
            encodeJson(
              workflowRuns(Array.from({ length: 100 }, (_, index) => page * 100 + index + 1)),
            ),
          ),
        );
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.listWorkflowRunsRequiringApproval({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          headSha: "abc123",
          headBranch: "feat/page",
          headRepositoryOwner: "octocat",
          isCrossRepository: true,
        }),
      );

      expect(error).toMatchObject({
        _tag: "GitHubWorkflowApprovalRefusedError",
        reason: "run-list-truncated",
        number: 7,
        observedCount: 1_100,
        limit: 1_000,
      });
      expect(error.message).toContain("more than 1000 workflow runs");
      assert.strictEqual(runPages, 11);
    }),
  );

  it.effect("sends a comment body as a variable, never inside the document", () =>
    Effect.gen(function* () {
      route([NODE_ID_QUERY, nodeIdAnswer("PR_7")]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.commentOnPullRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        body: "Looks good.",
      });

      expect(variablesOf("addComment(")).toEqual([{ subjectId: "PR_7", body: "Looks good." }]);
      expect(queryAt(mockedExecute.mock.calls.length - 1)).not.toContain("Looks good.");
    }),
  );

  it.effect("names the host on every repository it addresses", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          call.kind === "graphql" && call.operationName === "PullRequestList"
            ? emptyList()
            : emptySearch(),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.listPullRequests({
        cwd: "/w",
        repository: "acme/web",
        host: "github.acme.dev",
        state: "open",
        involvement: "all",
        viewer: "bilal",
        limit: 10,
      });

      assert.isAbove(mockedExecute.mock.calls.length, 0);
      expect(new Set(mockedExecute.mock.calls.map(([call]) => call.host))).toEqual(
        new Set(["github.acme.dev"]),
      );
      expect(searchOfCall(0)).toContain("repo:acme/web");
    }),
  );

  it.effect("reads one files page when GitHub refuses the diff, and says it is the last", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.fail(diffRefused));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(2, 1))));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const diff = yield* cli.getPullRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "github.acme.dev",
        number: 7,
      });

      assert.isFalse(diff.truncated);
      assert.isNull(diff.nextCursor);
      // The refusal covers one file's read too.
      assert.isUndefined(diff.withheldFilesReadable);
      expect(diff.patch).toContain("diff --git a/src/file1.ts b/src/file1.ts");
      expect(diff.patch).toContain("diff --git a/src/file2.ts b/src/file2.ts");
      assert.strictEqual(callAt(1).host, "github.acme.dev");
      assert.strictEqual(pathAt(1), "repos/acme/web/pulls/7/files?per_page=30&page=1");
    }),
  );

  it.effect("cuts one withheld file out of GitHub's whole diff", () =>
    Effect.gen(function* () {
      const sdk = "diff --git a/patches/sdk.patch b/patches/sdk.patch\n@@ -1 +1 @@\n-old\n+new\n";
      const patch = `diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n${sdk}diff --git a/z.ts b/z.ts\n@@ -1 +1 @@\n-y\n+z\n`;
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(patch)));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const ref = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
      const file = yield* cli.getPullRequestDiff({ ...ref, path: "patches/sdk.patch" });
      expect(file).toEqual({ patch: sdk, truncated: false, nextCursor: null });
      expect(pathAt(0)).toBe("repos/acme/web/pulls/7");
      expect(callAt(0)).toMatchObject({ kind: "rest", accept: "application/vnd.github.diff" });

      const minified = `diff --git a/b.js b/b.js\n@@ -10,2 +10,2 @@\n ${"c".repeat(1200)}\n-${"a".repeat(3000)}\n+${"b".repeat(1500)}\n`;
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(minified)));
      const shortened = yield* cli.getPullRequestDiff({ ...ref, path: "b.js" });
      expect(shortened.patch).toBe(
        `diff --git a/b.js b/b.js\n@@ -10,2 +10,2 @@\n ${"c".repeat(1000)} …[200 more characters]\n-${"a".repeat(1000)} …[2,000 more characters]\n+${"b".repeat(1000)} …[500 more characters]\n`,
      );

      mockedExecute.mockReturnValueOnce(Effect.succeed(output(patch, true)));
      const error = yield* Effect.flip(
        cli.getPullRequestDiff({ ...ref, path: "patches/sdk.patch" }),
      );
      expect(error._tag).toBe("GitHubPullRequestReadError");
    }),
  );

  it.effect("hands back a cursor for the next page rather than walking on by itself", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.fail(diffRefused));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(30, 0))));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const diff = yield* cli.getPullRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      assert.isFalse(diff.truncated);
      assert.isNotNull(diff.nextCursor);
      assert.strictEqual(mockedExecute.mock.calls.length, 2);
    }),
  );

  it.effect("refuses a cursor it never handed out rather than reading it into a request", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.getPullRequestDiff({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          cursor: "1&per_page=1",
        }),
      );

      assert.strictEqual(error._tag, "GitHubDiffCursorError");
      assert.strictEqual(mockedExecute.mock.calls.length, 0);
    }),
  );

  it.effect("ends the diff on a page with no files rather than asking for it again", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output("[]")));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const diff = yield* cli.getPullRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        cursor: "4",
      });

      assert.strictEqual(diff.patch, "");
      assert.isNull(diff.nextCursor);
    }),
  );

  it.effect("reports the refused diff when the files API cannot answer either", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.fail(diffRefused));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("not json")));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.getPullRequestDiff({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
        }),
      );

      assert.strictEqual(error, diffRefused);
    }),
  );

  it.effect("verifies a REST-forbidden account through GraphQL with the pinned credential", () =>
    Effect.gen(function* () {
      const input = { cwd: "/w", host: "github.identity-fallback.test" };
      const original = {
        token: Redacted.make("original-token"),
        fingerprint: `${input.host}:original`,
      };
      mockedCredential.mockReturnValue(Effect.succeed(original));
      mockedExecute.mockImplementation((call) =>
        Effect.gen(function* () {
          expect(yield* SourceControlRateLimit.CredentialScope).toBe(original.fingerprint);
          if (call.kind === "rest") {
            expect(call.path).toBe("user");
            expect(yield* GitHubRequestPolicy.PinnedGitHubCredential).toMatchObject({
              host: input.host,
              credentialFingerprint: original.fingerprint,
            });
            mockedCredential.mockReturnValue(
              Effect.succeed({
                token: Redacted.make("replacement-token"),
                fingerprint: `${input.host}:replacement`,
              }),
            );
            return yield* new GitHubRequestPolicy.GitHubApiResponseError({
              host: input.host,
              operation: "getRoutingIdentity",
              status: 403,
              githubErrors: ["Resource not accessible by integration"],
            });
          }
          expect(call.host).toBe(input.host);
          expect(call.authorization).toBe("Bearer original-token");
          expect(call.query).toMatch(/viewer\s*\{/);
          expect(call.query).toContain("databaseId");
          expect(call.query).toContain("login");
          return output(
            '{"data":{"viewer":{"databaseId":789,"login":"acme-app[bot]"}}}',
            false,
            false,
            graphqlQuota(0),
          );
        }),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const quota = yield* GitHubQuota.GitHubQuota;
      yield* quota
        .observe(input.host, graphqlQuota(1))
        .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, original.fingerprint));
      const identity = { accountId: "789", viewer: "acme-app[bot]" };
      expect(yield* cli.getRoutingIdentity(input)).toEqual(identity);

      mockedCredential.mockReturnValue(Effect.succeed(original));
      expect(yield* cli.getRoutingIdentity(input)).toEqual(identity);
      expect(mockedExecute).toHaveBeenCalledTimes(2);

      const exhausted = yield* quota
        .admit(input.host, "graphql")
        .pipe(
          Effect.provideService(SourceControlRateLimit.CredentialScope, original.fingerprint),
          Effect.flip,
        );
      expect(exhausted._tag).toBe("SourceControlRateLimitPausedError");
      yield* quota
        .admit(input.host, "graphql")
        .pipe(
          Effect.provideService(
            SourceControlRateLimit.CredentialScope,
            `${input.host}:replacement`,
          ),
        );
    }),
  );

  it.effect("rejects a null GraphQL account id without caching it", () =>
    Effect.gen(function* () {
      const input = { cwd: "/w", host: "github.identity-null.test" };
      const forbidden = new GitHubRequestPolicy.GitHubApiResponseError({
        host: input.host,
        operation: "getRoutingIdentity",
        status: 403,
      });
      mockedExecute
        .mockReturnValueOnce(Effect.fail(forbidden))
        .mockReturnValueOnce(
          Effect.succeed(output('{"data":{"viewer":{"databaseId":null,"login":"acme-app[bot]"}}}')),
        )
        .mockReturnValueOnce(Effect.fail(forbidden))
        .mockReturnValueOnce(
          Effect.succeed(output('{"data":{"viewer":{"databaseId":789,"login":"acme-app[bot]"}}}')),
        );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* cli.getRoutingIdentity(input).pipe(Effect.flip);
      expect(error._tag).toBe("GitHubViewerLoginUnavailableError");
      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "789",
        viewer: "acme-app[bot]",
      });
      expect(mockedExecute).toHaveBeenCalledTimes(4);
    }),
  );

  // regression: #18780 credentials that cannot read /user still load pull requests
  it.effect.each([
    new GitHubRequestPolicy.GitHubApiAuthenticationError({
      host: "github.identity-auth-error.test",
      operation: "getRoutingIdentity",
    }),
    new GitHubRequestPolicy.GitHubApiResponseError({
      host: "github.identity-server-error.test",
      operation: "getRoutingIdentity",
      status: 500,
    }),
  ])("preserves $_tag from REST identity verification without trying GraphQL", (error) =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.fail(error));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      expect(yield* cli.getRoutingIdentity({ cwd: "/w", host: error.host }).pipe(Effect.flip)).toBe(
        error,
      );
      expect(mockedExecute).toHaveBeenCalledTimes(1);
      expect(callAt(0)).toMatchObject({ kind: "rest", path: "user" });
    }),
  );

  it.effect("reuses verified credentials offline and refuses an unverified replacement", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const input = { cwd: "/w", host: "github.identity-cache.test" };
      mockedCredential.mockImplementation((host) =>
        Effect.succeed({ token: Redacted.make("test-credential-a"), fingerprint: `${host}:a` }),
      );
      mockedExecute.mockReturnValueOnce(Effect.succeed(output('{"id":123,"login":"maria-rcks"}')));
      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "123",
        viewer: "maria-rcks",
      });

      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "123",
        viewer: "maria-rcks",
      });
      expect(mockedExecute).toHaveBeenCalledTimes(1);

      mockedCredential.mockImplementation((host) =>
        Effect.succeed({ token: Redacted.make("test-credential-b"), fingerprint: `${host}:b` }),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.fail(
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: "github.com",
            operation: "getRoutingIdentity",
            status: 502,
          }),
        ),
      );
      const failure = yield* cli.getRoutingIdentity(input).pipe(Effect.flip);
      expect(failure._tag).toBe("GitHubApiResponseError");
      expect(String(failure)).not.toContain("test-credential-b");
      expect(mockedExecute).toHaveBeenCalledTimes(2);

      mockedExecute.mockReturnValueOnce(Effect.succeed(output('{"id":456,"login":"maria-rcks"}')));
      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "456",
        viewer: "maria-rcks",
      });
    }),
  );

  // regression: #41735 a thread id from another pull request is refused before any write
  it.effect.each([
    { mutation: "AddReviewThreadReply", body: "hello" },
    { mutation: "ResolveReviewThread", resolved: true },
    { mutation: "UnresolveReviewThread", resolved: false },
  ])("refuses $mutation on a review thread from another pull request", (write) =>
    Effect.gen(function* () {
      route([
        SUBJECT_SCOPE_QUERY,
        {
          data: {
            repository: { pullRequest: { id: "PR_thisOne" } },
            node: {
              __typename: "PullRequestReviewThread",
              id: "PRRT_other",
              threadPullRequest: { id: "PR_someOtherOne" },
            },
          },
        },
      ]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const target = {
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        threadId: "PRRT_other",
      };

      const error = yield* Effect.flip(
        cli
          .requireReviewThread(target)
          .pipe(
            Effect.andThen(
              write.body === undefined
                ? cli.setReviewThreadResolution({ ...target, resolved: write.resolved })
                : cli.replyToReviewThread({ ...target, body: write.body }),
            ),
          ),
      );

      assert.strictEqual(error._tag, "GitHubSubjectScopeError");
      expect(variablesOf(write.mutation)).toEqual([]);
    }),
  );

  // regression: #19564 only a refused reviewer path is retried; other failures surface as-is
  it.effect.each([
    {
      name: "check path",
      errors: [
        {
          ...refusedReviewer,
          path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"],
        },
      ],
    },
    { name: "HTTP 403", errors: [refusedReviewer], status: 403 },
    {
      name: "GraphQL rate limit",
      errors: [refusedReviewer, { message: "API rate limit exceeded", type: "RATE_LIMITED" }],
      tag: "GitHubApiRateLimitError",
    },
  ])("does not retry a reviewer refusal with $name", ({ name, errors, status = 200, tag }) =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            encodeJson(status === 401 ? { message: "Bad credentials" } : { data: null, errors }),
            false,
            false,
            {},
            status,
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const reads: ReadonlyArray<PullRequestRead> = [
        cli.getPullRequestDetail,
        cli.listReviewThreadComments,
      ];
      for (const [index, read] of reads.entries()) {
        const error = yield* read({
          ...pullRequestInput,
          host: `github-${name.replaceAll(" ", "-")}-${index}.test`,
        }).pipe(Effect.asVoid, Effect.flip);
        expect(error._tag).toBe(tag ?? "GitHubApiResponseError");
        if (error._tag === "GitHubApiResponseError")
          expect(error).toMatchObject({
            status,
            githubErrors: errors.map((e) =>
              "path" in e ? `${e.message} (at ${e.path.join(".")})` : e.message,
            ),
          });
        expect(mockedExecute).toHaveBeenCalledTimes(index + 1);
      }
    }),
  );

  it.effect("keeps thread cursors after a reviewer refusal", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(refusedReviewerResponse());
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(reviewThreadsPage([thread("T2", "c2")], "last"))),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(reviewThreadsPage([thread("T3", "c3")], null))),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = cli.listReviewThreadComments({
        ...pullRequestInput,
        repository: "acme/refused-threads",
      });
      const conversation = yield* read;
      expect(variablesOf("ReviewThreads").map((v) => v["requestedReviewers"])).toEqual([50, 0]);
      expect(variablesOf("ReviewThreadPages").map((v) => v["after"])).toEqual(["last"]);
      expect(conversation.comments.map((c) => c.id)).toEqual(["c2", "c3"]);
      expect(conversation.reviewers).toEqual([]);
      expect(conversation.truncated).toBe(false);

      mockedExecute.mockReturnValueOnce(Effect.succeed(output(reviewThreadsPage([], null))));
      yield* read;
      expect(variablesOf("ReviewThreads").at(-1)).toMatchObject({ requestedReviewers: 0 });
    }),
  );

  it.effect("decodes reviewers, labels and workflow checks without another detail read", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            encodeJson(
              coreResponse({
                baseRef: null,
                baseRefOid: "base-7",
                reviewRequests: {
                  nodes: [
                    { requestedReviewer: { __typename: "User", login: "reviewer", name: null } },
                    {
                      requestedReviewer: {
                        __typename: "Team",
                        slug: "maintainers",
                        combinedSlug: "octo/maintainers",
                        teamName: "Maintainers",
                        teamAvatarUrl: "https://avatars.githubusercontent.com/t/1",
                      },
                    },
                  ],
                },
                labels: {
                  nodes: [{ name: "bug", color: "ff0000", description: "Something is broken" }],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: "FAILURE",
                          contexts: {
                            nodes: [
                              checkRun({
                                name: "build",
                                status: "COMPLETED",
                                conclusion: "SUCCESS",
                                checkSuite: {
                                  status: "COMPLETED",
                                  workflowRun: {
                                    event: "push",
                                    runNumber: 1,
                                    workflow: { id: "W_linux", name: "linux" },
                                  },
                                },
                              }),
                              checkRun({
                                name: "build",
                                status: "COMPLETED",
                                conclusion: "FAILURE",
                                checkSuite: {
                                  status: "COMPLETED",
                                  workflowRun: {
                                    event: "push",
                                    runNumber: 1,
                                    workflow: { id: "W_windows", name: "windows" },
                                  },
                                },
                              }),
                            ],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        },
                      },
                    },
                  ],
                },
              }),
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const detail = yield* cli.getPullRequestDetail({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(mockedExecute).toHaveBeenCalledTimes(3);
      expect(variablesOf("query PullRequestOverview")).toMatchObject([{ baseOid: true }]);
      expect(detail.comparison).toBeNull();
      expect(detail.baseSha).toBe("base-7");
      expect(detail.reviewRequestLogins).toEqual(["reviewer"]);
      expect(detail.hasTeamReviewRequest).toBe(true);
      expect(detail.reviewRequestTeams).toEqual([
        {
          login: "octo/maintainers",
          name: "Maintainers",
          avatarUrl: "https://avatars.githubusercontent.com/t/1",
        },
      ]);
      expect(detail.labels).toEqual([
        { name: "bug", color: "ff0000", description: "Something is broken" },
      ]);
      expect(detail.checks).toHaveLength(2);
      expect(detail.checksState).toBe("failing");
    }),
  );

  const unresolvedCore = {
    ...coreResponse({ baseRef: { compare: null } }),
    errors: [unresolvedPullRef],
  };
  it.effect.each([
    { description: "alone", answers: [unresolvedCore], requestedReviewers: [100] },
    {
      description: "beside a refused reviewer",
      answers: [
        { ...unresolvedCore, errors: [unresolvedPullRef, refusedReviewer] },
        unresolvedCore,
      ],
      requestedReviewers: [100, 0],
    },
  ])(
    "reads a pull request without a pull ref, its comparison unknown ($description)",
    ({ answers, requestedReviewers }) =>
      Effect.gen(function* () {
        const overviews = [...answers];
        mockedExecute.mockImplementation((call) =>
          Effect.sync(() =>
            output(
              encodeJson(
                matches(call, "query PullRequestOverview") ? overviews.shift() : coreResponse(),
              ),
            ),
          ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const detail = yield* cli.getPullRequestDetail(pullRequestInput);
        expect(detail.number).toBe(7);
        expect(detail.comparison).toBeNull();
        expect(
          variablesOf("query PullRequestOverview").map((v) => v["requestedReviewers"]),
        ).toEqual(requestedReviewers);
      }),
  );

  it.effect("fails a missing pull ref beside another error, in GitHub's words", () =>
    Effect.gen(function* () {
      const refusedChecks = {
        type: "FORBIDDEN",
        message: "Resource not accessible by integration",
        path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"],
      };
      route(
        [
          "query PullRequestOverview",
          { ...unresolvedCore, errors: [unresolvedPullRef, refusedChecks] },
        ],
        ...detailRoutes(coreResponse()),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(cli.getPullRequestDetail(pullRequestInput));
      expect(error).toMatchObject({
        _tag: "GitHubApiResponseError",
        status: 200,
        githubErrors: [
          "Could not resolve head ref 'refs/pull/7/head'. (at repository.pullRequest.baseRef.compare)",
          "Resource not accessible by integration (at repository.pullRequest.commits.nodes.0.commit.statusCheckRollup)",
        ],
      });
    }),
  );

  it.effect("still reads a pull request GitHub cannot find as missing, in GitHub's words", () =>
    Effect.gen(function* () {
      const { data } = coreResponse();
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            encodeJson({
              data: { repository: { ...data.repository, pullRequest: null } },
              errors: [
                {
                  type: "NOT_FOUND",
                  message: "Could not resolve to a PullRequest with the number of 7.",
                  path: ["repository", "pullRequest"],
                },
              ],
            }),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(cli.getPullRequestDetail(pullRequestInput));
      expect(error).toMatchObject({
        _tag: "GitHubApiNotFoundError",
        githubErrors: [
          "Could not resolve to a PullRequest with the number of 7. (at repository.pullRequest)",
        ],
      });
    }),
  );

  it.effect.each([false, true])(
    "continues after the first check page without reading it twice (reviewer refusal: %s)",
    (refused) =>
      Effect.gen(function* () {
        // The rollup knows of the failure the second page carries.
        const answer = coreWithChecks(
          [checkRun({ name: "first", conclusion: "SUCCESS" })],
          "c1",
          "FAILURE",
        );
        mockedExecute.mockImplementation((call) => {
          const variables = call.kind === "graphql" ? call.variables : undefined;
          if (variables?.["requestedReviewers"] === 100 && refused)
            return refusedReviewerResponse();
          return Effect.succeed(
            output(
              variables?.["after"] === "c1"
                ? checkContextsPage([checkRun({ name: "last", conclusion: "FAILURE" })], null)
                : encodeJson(answer),
            ),
          );
        });
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const read = cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: `acme/refused-checks-${refused}`,
        });
        const detail = yield* read;
        expect(detail.reviewRequestLogins).toEqual([]);
        expect(detail.reviewRequestTeams).toEqual([]);
        expect(detail.hasTeamReviewRequest).toBe(false);
        expect(detail.checks.map((check) => check.name).sort()).toEqual(["first", "last"]);
        expect(detail.checksState).toBe("failing");
        expect(detail.checksTruncated).toBe(false);
        expect(
          variablesOf("PullRequestCheckContexts").map((v) => [v["after"], v["workflowRuns"]]),
        ).toEqual([
          [null, true],
          ["c1", false],
        ]);
        const reviewers = refused ? [100, 0] : [100];
        const asked = () =>
          variablesOf("query PullRequestOverview").map((v) => v["requestedReviewers"]);
        expect(asked()).toEqual(reviewers);
        // The refusal is remembered.
        yield* read;
        expect(asked()).toEqual([...reviewers, reviewers.at(-1)]);
      }),
  );

  // Agents pin approvals and merges to this head, so its checks must be of the same commit.
  it.effect("reads one document when a push lands between the parallel ones", () =>
    Effect.gen(function* () {
      const at = (headRefOid: string, name: string) => {
        const answer = coreWithChecks([checkRun({ name, conclusion: "SUCCESS" })], null);
        answer.data.repository.pullRequest.headRefOid = headRefOid;
        return answer;
      };
      route(
        ["query PullRequestCheckContexts", at("replaced", "old")],
        ["query PullRequestCore", at("pushed", "new")],
        ...detailRoutes(at("pushed", "new")),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const detail = yield* cli.getPullRequestDetail(pullRequestInput);
      expect(detail.headSha).toBe("pushed");
      expect(detail.checks.map((check) => check.name)).toEqual(["new"]);
      expect(detail.workflowRuns).toBeUndefined();
    }),
  );

  const actionsSuites = {
    totalCount: 1,
    nodes: [
      {
        status: "QUEUED",
        conclusion: null,
        workflowRun: {
          url: "https://github.com/acme/web/actions/runs/51",
          workflow: { name: "CI" },
        },
      },
    ],
  };
  const withSuites = (checkSuites: unknown) => {
    const commit = {
      checkSuites,
      statusCheckRollup: {
        state: "SUCCESS",
        contexts: {
          nodes: [checkRun({ name: "build", conclusion: "SUCCESS" })],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    };
    return coreResponse({ commits: { nodes: [{ commit }] } });
  };

  it.effect("reads the checks and the head's workflow runs in one lean document", () =>
    Effect.gen(function* () {
      route(["query PullRequestCheckContexts", withSuites(actionsSuites)]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = yield* cli.getPullRequestChecks(pullRequestInput);
      expect(read).toMatchObject({
        state: "open",
        headSha: "abc123",
        headBranch: "feature",
        isCrossRepository: false,
        checks: [{ name: "build", status: "success" }],
        workflowRuns: { awaitingApproval: false, unfinished: [{ id: 51, name: "CI" }] },
      });
      expect(mockedExecute).toHaveBeenCalledOnce();
      expect(varsAt(0)).toMatchObject({ after: null, workflowRuns: true });
    }),
  );

  it.effect("walks every page of a lean checks read and asks Enterprise for no workflow runs", () =>
    Effect.gen(function* () {
      serveDetail(coreWithChecks([checkRun({ name: "first", conclusion: "SUCCESS" })], "c1"), () =>
        checkContextsPage([checkRun({ name: "last", conclusion: "FAILURE" })], null),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = yield* cli.getPullRequestChecks({ ...pullRequestInput, host: "ghe.test" });
      expect(read.checks.map((check) => check.name).sort()).toEqual(["first", "last"]);
      expect(read.workflowRuns).toBeUndefined();
      expect(mockedExecute.mock.calls.map(([call]) => call.kind)).toEqual(["graphql", "graphql"]);
      expect([varsAt(0), varsAt(1)]).toMatchObject([{ after: null }, { after: "c1" }]);
      for (const [call] of mockedExecute.mock.calls) {
        if (call.kind === "graphql") {
          expect(call.query).not.toContain("isRequired");
          expect(call.query).not.toContain("checkSuites");
        }
      }
    }),
  );

  it.effect("keeps the checks of a head whose check suites GitHub refuses", () =>
    Effect.gen(function* () {
      const refusal = {
        type: "FORBIDDEN",
        message: "Resource not accessible by personal access token",
        path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "checkSuites"],
      };
      route(["query PullRequestCheckContexts", { ...withSuites(null), errors: [refusal] }]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = yield* cli.getPullRequestChecks(pullRequestInput);
      expect(read.checks.map((check) => check.name)).toEqual(["build"]);
      expect(read.workflowRuns).toBeUndefined();
    }),
  );

  it.effect(
    "lets the whole rollup, not its first page, say which gates a newer run superseded",
    () =>
      Effect.gen(function* () {
        const OLD_GATE = "https://github.com/acme/web/actions/runs/47458139862/job/145478717300";
        const NEW_GATE = "https://github.com/acme/web/actions/runs/47461489662/job/145489927550";
        // Page one alone would hold run 2823's gate: run 2824 is going and has not reported its own.
        serveDetail(
          coreWithChecks(
            [
              workflowCheck(2823, "COMPLETED", {
                id: "CR_2823",
                name: "PR gate",
                conclusion: "SUCCESS",
                isRequired: true,
                permalink: OLD_GATE,
                detailsUrl: OLD_GATE,
                completedAt: "2026-12-05T01:05:02Z",
              }),
              workflowCheck(2824, "IN_PROGRESS", {
                id: "CR_2824_secrets",
                name: "secrets",
                conclusion: "SUCCESS",
                completedAt: "2026-12-05T01:29:45Z",
              }),
            ],
            "c1",
          ),
          () =>
            checkContextsPage(
              [
                workflowCheck(2824, "IN_PROGRESS", {
                  id: "CR_2824",
                  name: "PR gate",
                  conclusion: "SUCCESS",
                  isRequired: true,
                  permalink: NEW_GATE,
                  detailsUrl: NEW_GATE,
                  completedAt: "2026-12-05T01:33:42Z",
                }),
                workflowCheck(2824, "IN_PROGRESS", {
                  id: "CR_2824_test",
                  name: "test (server)",
                  status: "IN_PROGRESS",
                  conclusion: null,
                  completedAt: "0001-01-01T00:00:00Z",
                }),
              ],
              null,
            ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const detail = yield* cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: "acme/superseded",
        });

        expect(
          detail.checks.map(({ name, status, observationId }) => [name, status, observationId]),
        ).toEqual([
          ["PR gate", "success", "CR_2824"],
          ["secrets", "success", "CR_2824_secrets"],
          ["test (server)", "pending", "CR_2824_test"],
        ]);
        expect(detail.checks[0]?.checkRunId).toBe("145489927550");
        expect(detail.supersededGateIds).toBeUndefined();
        expect(detail.checksInProgress).toBe(true);
        expect(detail.checksTruncated).toBe(false);
        expect(detail.checksState).toBe("pending");
      }),
  );

  it.effect("keeps a rollup it could not finish reading pending, and says it was cut short", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.sync(() => {
          const after = String(call.kind === "graphql" ? call.variables?.["after"] : "");
          return output(
            call.kind === "rest"
              ? "{}"
              : typeof call.variables?.["after"] === "string"
                ? checkContextsPage(
                    [checkRun({ name: `check ${after}`, conclusion: "SUCCESS" })],
                    `next ${after}`,
                    "abc123",
                    "PENDING",
                  )
                : encodeJson(
                    coreWithChecks(
                      [checkRun({ name: "first", conclusion: "SUCCESS" })],
                      "c1",
                      "PENDING",
                    ),
                  ),
          );
        }),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const detail = yield* cli.getPullRequestDetail({
        ...pullRequestInput,
        repository: "acme/long-checks",
      });

      expect(mockedExecute).toHaveBeenCalledTimes(12);
      expect(detail.checks).toHaveLength(10);
      expect(detail.checks.every((check) => check.status === "success")).toBe(true);
      expect(detail.checksTruncated).toBe(true);
      expect(detail.checksInProgress).toBe(true);
      expect(detail.checksState).toBe("pending");
      const after = variablesOf("PullRequestCheckContexts").map((variables) => variables["after"]);
      expect(after).toHaveLength(10);
      expect(after.slice(0, 3)).toEqual([null, "c1", "next c1"]);
    }),
  );

  it.effect(
    "walks every check page even when the rollup is green, and lets a green rollup vouch past the page limit",
    () =>
      Effect.gen(function* () {
        // First, a two-page green PR must still read page 2 so newer check runs on page 2 are seen.
        serveDetail(
          coreWithChecks([checkRun({ name: "first", conclusion: "SUCCESS" })], "c1", "SUCCESS"),
          () =>
            checkContextsPage(
              [checkRun({ name: "second", conclusion: "SUCCESS" })],
              null,
              "abc123",
              "SUCCESS",
            ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const twoPage = yield* cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: "acme/two-page-green",
        });
        expect(mockedExecute).toHaveBeenCalledTimes(4);
        expect(twoPage.checks.map((check) => check.name)).toEqual(["first", "second"]);
        expect(twoPage.checksTruncated).toBe(false);
        expect(twoPage.checksInProgress).toBeUndefined();
        expect(twoPage.checksState).toBe("passing");

        // Second, once the ten-page walk stops short, a green rollup still vouches for the tail.
        mockedExecute.mockClear();
        mockedExecute.mockImplementation((call) =>
          Effect.sync(() => {
            const after =
              call.kind === "graphql" ? String(call.variables?.["after"] ?? "") : undefined;
            return output(
              call.kind !== "graphql"
                ? ""
                : typeof call.variables?.["after"] === "string"
                  ? checkContextsPage(
                      [checkRun({ name: `check ${after}`, conclusion: "SUCCESS" })],
                      `next ${after}`,
                      "abc123",
                      "SUCCESS",
                    )
                  : encodeJson(
                      coreWithChecks(
                        [checkRun({ name: "first", conclusion: "SUCCESS" })],
                        "c1",
                        "SUCCESS",
                      ),
                    ),
            );
          }),
        );
        const detail = yield* cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: "acme/wide-checks",
        });

        expect(mockedExecute).toHaveBeenCalledTimes(12);
        expect(detail.checks).toHaveLength(10);
        expect(detail.checksTruncated).toBe(false);
        expect(detail.checksInProgress).toBeUndefined();
        expect(detail.checksState).toBe("passing");
      }),
  );

  it.effect(
    "reads on to the failure a rollup reports past the page the detail read cut short",
    () =>
      Effect.gen(function* () {
        serveDetail(
          coreWithChecks([checkRun({ name: "first", conclusion: "SUCCESS" })], "c1", "FAILURE"),
          () =>
            checkContextsPage(
              [
                checkRun({ name: "second", conclusion: "SUCCESS" }),
                checkRun({ name: "last", conclusion: "FAILURE" }),
              ],
              null,
              "abc123",
              "FAILURE",
            ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const detail = yield* cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: "acme/late-failure",
        });

        expect(mockedExecute).toHaveBeenCalledTimes(4);
        expect(detail.checks.map((check) => [check.name, check.status])).toEqual([
          ["last", "failure"],
          ["first", "success"],
          ["second", "success"],
        ]);
        expect(detail.checksTruncated).toBe(false);
        expect(detail.checksInProgress).toBeUndefined();
        expect(detail.checksState).toBe("failing");
      }),
  );

  it.effect(
    "keeps a gate's newer failure that only a later page reported, over the older pass the first page would hold",
    () =>
      Effect.gen(function* () {
        const gate = (runNumber: number, id: string, conclusion: string, completedAt: string) =>
          workflowCheck(runNumber, "COMPLETED", {
            id,
            name: "PR gate",
            conclusion,
            isRequired: true,
            permalink: GATE_JOB_URL,
            detailsUrl: GATE_JOB_URL,
            completedAt,
          });
        serveDetail(
          coreWithChecks(
            [
              gate(2822, "CR_2822", "SUCCESS", "2026-12-05T00:55:00Z"),
              workflowCheck(2824, "IN_PROGRESS", {
                id: "CR_2824_prepare",
                name: "prepare",
                conclusion: "SUCCESS",
                completedAt: "2026-12-05T01:29:45Z",
              }),
            ],
            "c1",
            "FAILURE",
          ),
          () =>
            checkContextsPage(
              [gate(2823, "CR_2823", "FAILURE", "2026-12-05T01:05:02Z")],
              null,
              "abc123",
              "FAILURE",
            ),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const detail = yield* cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: "acme/gate-between",
        });

        expect(
          detail.checks.map(({ name, status, observationId }) => [name, status, observationId]),
        ).toEqual([
          ["PR gate", "failure", "CR_2823"],
          ["prepare", "success", "CR_2824_prepare"],
        ]);
        expect(detail.supersededGateIds).toBeUndefined();
        expect(detail.checksInProgress).toBe(true);
        expect(detail.checksTruncated).toBe(false);
        expect(detail.checksState).toBe("failing");
      }),
  );

  it.effect("reads an Actions job's annotations by the job a detail read named, not its run", () =>
    Effect.gen(function* () {
      const job = "https://github.com/octo/repo/actions/runs/10/job/11";
      mockedExecute.mockImplementation((call) =>
        Effect.sync(() =>
          output(
            call.kind === "graphql"
              ? encodeJson(
                  coreWithChecks(
                    [
                      checkRun({
                        name: "build",
                        conclusion: "SUCCESS",
                        permalink: job,
                        detailsUrl: job,
                      }),
                    ],
                    null,
                  ),
                )
              : call.path.includes("/annotations?")
                ? encodeJson([
                    {
                      path: "test.ts",
                      start_line: 8,
                      annotation_level: "failure",
                      message: "Broken",
                    },
                  ])
                : "setup\nbuild\nError: boom",
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const [build] = (yield* cli.getPullRequestDetail(pullRequestInput)).checks;
      if (build === undefined || build.checkRunId === undefined)
        return yield* Effect.die("the check was not read with its job id");
      expect(build.checkRunId).toBe("11");
      const [log] = yield* cli.readCheckLogs({
        host: "github.com",
        repository: "octo/repo",
        checks: [{ name: build.name, url: build.url, checkRunId: build.checkRunId }],
        tailLines: 5,
      });
      expect(log).toMatchObject({
        annotations: [{ path: "test.ts", line: 8, message: "Broken" }],
        log: "setup\nbuild\nError: boom",
      });
      expect(restCallsTo("/annotations").map((call) => call.path)).toEqual([
        "repos/octo/repo/check-runs/11/annotations?per_page=20",
      ]);
      expect(restCallsTo("/logs").map((call) => call.path)).toEqual([
        "repos/octo/repo/actions/jobs/11/logs",
      ]);
    }),
  );

  it.effect.each([false, true])(
    "refuses to combine checks from different head revisions (reviewer refusal: %s)",
    (refused) =>
      Effect.gen(function* () {
        const response = coreResponse({
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "PENDING",
                    contexts: {
                      nodes: [],
                      pageInfo: { hasNextPage: true, endCursor: "c1" },
                    },
                  },
                },
              },
            ],
          },
        });
        mockedExecute.mockImplementation((call) => {
          const variables = call.kind === "graphql" ? call.variables : undefined;
          return refused && variables?.["requestedReviewers"] === 100
            ? refusedReviewerResponse()
            : Effect.succeed(
                output(
                  variables?.["after"] === "c1"
                    ? checkContextsPage([], null, "new-head")
                    : encodeJson(response),
                ),
              );
        });
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const error = yield* Effect.flip(
          cli.getPullRequestDetail({
            cwd: "/w",
            repository: `acme/head-changed-${refused}`,
            host: "github.com",
            number: 7,
          }),
        );
        expect(error._tag).toBe("GitHubPullRequestReadError");
      }),
  );

  it.effect("preserves the reserve for automatic detail reads and allows manual checks", () =>
    Effect.gen(function* () {
      const response = coreResponse();
      mockedExecute.mockReturnValue(
        Effect.succeed(output(encodeJson(response), false, false, graphqlQuota(499))),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const input = {
        cwd: "/w",
        repository: "acme/web",
        host: "github.core-reserve.test",
        number: 7,
      };
      yield* cli.getPullRequestDetail(input);
      const error = yield* Effect.flip(cli.getPullRequestDetail(input));
      expect(error._tag).toBe("SourceControlRateLimitPausedError");
      expect(mockedExecute).toHaveBeenCalledOnce();
      yield* cli
        .getPullRequestDetail(input)
        .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));
      expect(mockedExecute).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("fails a files page too large to read rather than calling the diff whole", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.fail(diffRefused));
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(1, 1), true)));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.getPullRequestDiff({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
        }),
      );

      assert.strictEqual(error, diffRefused);
    }),
  );

  it.effect("pages an oversized patch by file rather than handing back a severed one", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output("diff --git a/a b/a\n@@ -1 +1 @@", true)),
      );
      mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(1, 1))));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const slice = yield* cli.getPullRequestDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      assert.strictEqual(pathAt(1), "repos/acme/web/pulls/7/files?per_page=30&page=1");
      expect(slice.patch).toContain("src/file1.ts");
      expect(slice.patch).not.toContain("diff --git a/a b/a");
      assert.isTrue(slice.withheldFilesReadable);
      assert.strictEqual(mockedExecute.mock.calls.length, 2);
    }),
  );

  it.effect("follows the cursor to the review threads the first page left behind", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            reviewThreadsPage([thread("PRRT_1", "c1")], "Y3Vyc29yOjE", [
              { __typename: "User", login: "prior", name: null, avatarUrl: "https://avatars/p" },
            ]),
          ),
        ),
      );
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            reviewThreadsPage(
              [
                {
                  ...thread("PRRT_2", "c2"),
                  comments: threadComments(["c2"], null, 1, {
                    __typename: "Bot",
                    login: "later-bot",
                    avatarUrl: "https://avatars/later-bot",
                  }),
                },
              ],
              null,
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const conversation = yield* cli.listReviewThreadComments({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(callAt(0)).toMatchObject({ operationName: "ReviewThreads" });
      // Later pages ask for the threads alone and keep the first page's PR-wide fields.
      const later = callAt(1);
      assert(later.kind === "graphql");
      expect(later).toMatchObject({
        operationName: "ReviewThreadPages",
        variables: { after: "Y3Vyc29yOjE" },
      });
      for (const field of ["reviewRequests", "commits(", "reviewDismissals", "latestReviews"])
        expect(later.query).not.toContain(field);
      expect(conversation.comments.map((comment) => comment.id)).toEqual(["c1", "c2"]);
      expect(conversation.reviewers.map((reviewer) => reviewer.login)).toEqual(["prior"]);
      expect(conversation.botLogins.has("later-bot")).toBe(true);
      assert.isFalse(conversation.truncated);
    }),
  );

  it.effect("stops at the thread bound and says the conversation was cut short", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            reviewThreadsPage(
              [{ ...thread("PRRT_1", "c1"), comments: threadComments(["c1"], "Y3Vyc29yOjI", 3) }],
              "Y3Vyc29yOjE",
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const conversation = yield* cli.listReviewThreadComments({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      assert.strictEqual(mockedExecute.mock.calls.length, 10);
      assert.isTrue(conversation.truncated);
      assert.isTrue(conversation.reviewThreadsTruncated);
    }),
  );

  it.effect("leaves a long thread paged until the reader asks for more", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(
          output(
            reviewThreadsPage(
              [{ ...thread("PRRT_1", "c1"), comments: threadComments(["c1"], "Y3Vyc29yOjI", 3) }],
              null,
            ),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const conversation = yield* cli.listReviewThreadComments({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      assert.strictEqual(mockedExecute.mock.calls.length, 1);
      expect(conversation.comments.map((comment) => comment.id)).toEqual(["c1"]);
      expect(conversation.reviewThreads[0]).toMatchObject({
        commentCount: 3,
        nextCommentsCursor: "Y3Vyc29yOjI",
      });
      assert.isTrue(conversation.truncated);
      assert.isFalse(conversation.reviewThreadsTruncated);
    }),
  );

  it.effect("reads one requested page from a review thread cursor", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(threadCommentsPage(["c2", "c3"], null, 3))),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const page = yield* cli.getReviewThreadComments({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        threadId: "PRRT_1",
        cursor: "Y3Vyc29yOjI",
      });

      expect(varsAt(0)).toMatchObject({
        owner: "acme",
        name: "web",
        number: 7,
        threadId: "PRRT_1",
        after: "Y3Vyc29yOjI",
      });
      assert.strictEqual(mockedExecute.mock.calls.length, 1);
      expect(page.comments.map((comment) => comment.id)).toEqual(["c2", "c3"]);
      expect(page.nextCursor).toBeNull();
    }),
  );

  it.effect("refuses a review thread from another pull request", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(
        Effect.succeed(output(threadCommentsPage(["foreign"], null, 1, "PR_8"))),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      const error = yield* Effect.flip(
        cli.getReviewThreadComments({
          cwd: "/w",
          repository: "acme/web",
          host: "github.com",
          number: 7,
          threadId: "PRRT_FOREIGN",
          cursor: "Y3Vyc29yOjI",
        }),
      );

      assert.strictEqual(error._tag, "GitHubSubjectScopeError");
    }),
  );

  it.effect("stops GraphQL reads at the protected reserve until reset", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(
        Effect.succeed(
          output(
            encodeJson({
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: false,
                  rebaseMergeAllowed: true,
                  autoMergeAllowed: true,
                  viewerPermission: "READ",
                  pullRequest: {
                    headRefOid: "abc123",
                    viewerCanUpdate: true,
                    viewerDidAuthor: true,
                    headRepository: null,
                  },
                },
              },
            }),
            false,
            false,
            graphqlQuota(499),
          ),
        ),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const input = {
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      } as const;

      yield* cli.getViewerAccess(input);

      const error = yield* Effect.flip(cli.getViewerAccess(input));

      assert.strictEqual(error._tag, "SourceControlRateLimitPausedError");
      if (error._tag !== "SourceControlRateLimitPausedError") return;
      assert.strictEqual(error.host, "github.com");
      assert.strictEqual(error.retryAt, Date.parse("2099-08-13T14:00:00Z"));
      assert.strictEqual(mockedExecute.mock.calls.length, 1);
      yield* TestClock.setTime(Date.parse("2100-01-01T00:00:00Z"));
    }),
  );

  it.effect("takes labels off one at a time, naming each in the path encoded", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValue(Effect.succeed(output("[]")));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

      yield* cli.setLabels({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        labels: ["good first issue", "area/web"],
        applied: false,
      });

      assert.strictEqual(mockedExecute.mock.calls.length, 2);
      expect(callAt(0)).toMatchObject({
        method: "DELETE",
        path: "repos/acme/web/issues/7/labels/good%20first%20issue",
      });
      expect(callAt(1)).toMatchObject({
        method: "DELETE",
        path: "repos/acme/web/issues/7/labels/area%2Fweb",
      });
    }),
  );

  it.effect(
    "rejects path-traversal repository selectors with zero HTTP requests across REST and stack APIs",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const badRepos = [
          "../user#",
          "foo/bar/../../user#",
          "../user/emails#",
          "owner/repo?x=1#",
          "owner/..",
          "../repo",
        ] as const;
        for (const repository of badRepos) {
          const base = { cwd: "/w", host: "github.com", repository, number: 7 } as const;
          expect((yield* Effect.flip(cli.getPullRequestDiff(base)))._tag).toBe(
            "GitHubRepositorySelectorError",
          );
          expect((yield* Effect.flip(cli.getPullRequestStack(base)))._tag).toBe(
            "GitHubRepositorySelectorError",
          );
          expect((yield* Effect.flip(cli.updatePullRequest({ ...base, title: "x" })))._tag).toBe(
            "GitHubRepositorySelectorError",
          );
          expect(
            (yield* Effect.flip(
              cli.submitReview({ ...base, verdict: "comment", body: "ok", comments: [] }),
            ))._tag,
          ).toBe("GitHubRepositorySelectorError");
          expect(
            (yield* Effect.flip(cli.setLabels({ ...base, labels: ["bug"], applied: true })))._tag,
          ).toBe("GitHubRepositorySelectorError");
          expect(
            (yield* Effect.flip(
              cli.runPullRequestAction({ ...base, action: "merge", stackNumber: 1 }),
            ))._tag,
          ).toBe("GitHubRepositorySelectorError");
          expect(
            (yield* Effect.flip(
              cli.revalidateChecks(base, Effect.die("must not fall back on invalid repo")),
            ))._tag,
          ).toBe("GitHubRepositorySelectorError");
        }
        expect(mockedExecute).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "stops polling actions/runs after HTTP 403 permission denial while keeping 304 check caching",
    () =>
      Effect.gen(function* () {
        const sha = "a".repeat(40);
        const headJson = JSON.stringify({
          head: { sha, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        });
        let restCalls: Array<string> = [];
        mockedExecute.mockImplementation((call) => {
          if (call.kind !== "rest") return Effect.die("unexpected graphql");
          restCalls.push(call.path);
          if (call.path.includes("/actions/runs")) {
            return Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: call.host,
                operation: call.operation,
                status: 403,
                githubErrors: ["Resource not accessible by personal access token"],
              }),
            );
          }
          if (call.ifNoneMatch === '"etag-1"') {
            return Effect.succeed({
              status: 304,
              headers: { etag: '"etag-1"' },
              body: "",
              truncated: false,
              invalidUtf8: false,
            });
          }
          return Effect.succeed({
            status: 200,
            headers: { etag: '"etag-1"' },
            body: call.path.includes("/pulls/") ? headJson : "{}",
            truncated: false,
            invalidUtf8: false,
          });
        });

        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        let readCalls = 0;
        const read = Effect.sync(() => {
          readCalls += 1;
          return {
            state: "open" as const,
            headSha: sha,
            checks: [
              {
                name: "ci",
                status: "success" as const,
                description: null,
                url: null,
              },
            ],
            workflowApprovalsRequired: 0,
          };
        });
        const pinned = {
          host: "github.com",
          token: Redacted.make("tok"),
          credentialFingerprint: "fp-403",
          source: "settings" as const,
        };
        const input = { cwd: "/w", host: "github.com", repository: "acme/web", number: 77 };

        const first = yield* cli
          .revalidateChecks(input, read)
          .pipe(Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned));
        expect(first.state).toBe("open");
        expect(readCalls).toBe(1);
        expect(restCalls.filter((path) => path.includes("/actions/runs"))).toHaveLength(1);

        restCalls = [];
        const second = yield* cli
          .revalidateChecks(input, read)
          .pipe(Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned));
        expect(second).toEqual(first);
        expect(readCalls).toBe(1);
        expect(restCalls.filter((path) => path.includes("/actions/runs"))).toHaveLength(0);
        expect(restCalls).toHaveLength(3);
      }),
  );

  it.effect(
    "omits stack, stackEntry, and isRequired fields completely from Enterprise GraphQL queries",
    () =>
      Effect.gen(function* () {
        const enterprise = { cwd: "/w", host: "ghe.corp", repository: "acme/web", number: 7 };
        mockedExecute.mockImplementation((call) => {
          if (call.kind !== "graphql") return Effect.die("unexpected rest");
          if (call.query.includes("PullRequestSummary")) {
            return Effect.succeed(
              output(
                encodeJson({
                  data: {
                    _0_repository: {
                      pullRequest: {
                        number: 7,
                        title: "GHE PR",
                        url: "https://ghe.corp/acme/web/pull/7",
                        state: "OPEN",
                        isDraft: false,
                        mergeable: "MERGEABLE",
                        reviewDecision: "APPROVED",
                        additions: 1,
                        deletions: 0,
                        changedFiles: 1,
                        updatedAt: "2026-07-01T00:00:00Z",
                        mergedAt: null,
                        closedAt: null,
                        headRefName: "feat",
                        baseRefName: "main",
                        baseRefOid: "base-1",
                        author: { __typename: "User", login: "octo", avatarUrl: "", name: null },
                        latestReviews: { nodes: [] },
                        commits: {
                          nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (call.query.includes("PullRequestSearch")) {
            return Effect.succeed(
              output(
                encodeJson({
                  data: {
                    search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  },
                }),
              ),
            );
          }
          if (call.query.includes("PullRequestList")) {
            return Effect.succeed(
              output(
                encodeJson({
                  data: {
                    repository: {
                      pullRequests: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [],
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(output(encodeJson(coreResponse())));
        });

        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const summaryFiber = yield* cli.getPullRequestSummary(enterprise).pipe(Effect.forkChild);
        yield* TestClock.adjust("15 millis");
        yield* Fiber.join(summaryFiber);
        yield* cli.listPullRequests({
          ...enterprise,
          state: "open",
          involvement: "all",
          viewer: "octo",
          limit: 10,
        });
        yield* cli.getPullRequestDetail(enterprise);

        const queries = mockedExecute.mock.calls.flatMap(([call]) =>
          call.kind === "graphql" ? [call.query] : [],
        );
        expect(queries.length).toBeGreaterThanOrEqual(3);
        for (const query of queries) {
          expect(query).not.toContain("stackEntry");
          expect(query).not.toContain("isRequired");
          expect(query).not.toMatch(/\bstack\b/);
        }
      }),
  );
});

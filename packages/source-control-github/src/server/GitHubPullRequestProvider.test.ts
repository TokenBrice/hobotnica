import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SourceControlProviderKind } from "@hobotnica/contracts";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import {
  type GitHubPullRequestApiError,
  GitHubPullRequestReadError,
  GitHubViewerLoginUnavailableError,
  GitHubWorkflowApprovalRefusedError,
} from "./gitHubPullRequestApiErrors.ts";
import type { GitHubPullRequestCore } from "./gitHubPullRequestJson.ts";
import { gitHubViewerPermissions, loginAvatarUrl, make } from "./GitHubPullRequestProvider.ts";
import type { GitHubReviewThreadComments } from "./gitHubPullRequestJson.ts";

const coreFields = {
  maintainerCanModify: true,
  canEditMaintainerEdits: false,
  reviewRequestTeams: [],
  checksTruncated: false,
  comparison: { behindBy: 0, viewerCanUpdate: true },
  viewerAccess: {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  },
};

it.effect("maps credential verification failures without relabeling operation failures", () =>
  Effect.gen(function* () {
    let verificationFails = true;
    let operations = 0;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          withVerifiedCredential: (_input, use) =>
            verificationFails
              ? Effect.fail(
                  new GitHubViewerLoginUnavailableError({
                    cwd: "/w",
                  }),
                )
              : use({ accountId: "123", viewer: "viewer", credentialFingerprint: "fingerprint" }),
        }),
      ),
    );
    const verify = provider.withVerifiedCredential;
    if (verify === undefined)
      return yield* Effect.die("credential verification was not implemented");
    const input = { cwd: "/w", host: "github.com" };
    const operation = () =>
      Effect.sync(() => {
        operations++;
      }).pipe(Effect.andThen(Effect.fail("operation-failed")));
    expect(yield* verify(input, operation).pipe(Effect.flip)).toMatchObject({
      _tag: "PullRequestProviderError",
      operation: "routeIdentity",
    });
    expect(operations).toBe(0);
    verificationFails = false;
    expect(yield* verify(input, operation).pipe(Effect.flip)).toBe("operation-failed");
    expect(operations).toBe(1);
  }),
);

it.effect.each([
  { status: 403, githubErrorTypes: [], reason: "forbidden" },
  { status: 503, githubErrorTypes: [], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN"], reason: "forbidden" },
  { status: 200, githubErrorTypes: ["INTERNAL"], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", "NOT_FOUND"], reason: "forbidden" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", "INTERNAL"], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN", null], reason: "failed" },
])("classifies GitHub response $status as $reason", ({ status, githubErrorTypes, reason }) =>
  Effect.gen(function* () {
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: "detail",
                status,
                githubErrorTypes,
              }),
            ),
        }),
      ),
    );
    const error = yield* provider
      .getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      })
      .pipe(Effect.flip);
    expect(error.reason).toBe(reason);
  }),
);

it.effect("advertises standalone branch deletion for source repository writers", () =>
  Effect.gen(function* () {
    let action: string | undefined;
    const provider = yield* make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          runPullRequestAction: (input) =>
            Effect.sync(() => {
              action = input.action;
            }),
        }),
      ),
    );
    expect(provider.capabilities.deleteBranch).toBe(true);
    expect(provider.capabilities.actions).toContain("delete-branch");
    yield* provider.runAction({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
      action: "delete-branch",
    });
    expect(action).toBe("delete-branch");
    const access = {
      canWrite: false,
      canTriage: false,
      canUpdate: false,
      didAuthor: false,
      canDeleteBranch: true,
      autoMergeAllowed: true,
    };
    expect(gitHubViewerPermissions(access).actions).toContain("delete-branch");
    expect(
      gitHubViewerPermissions({
        ...access,
        canWrite: true,
        didAuthor: true,
        canDeleteBranch: false,
      }).actions,
    ).not.toContain("delete-branch");
  }),
);

describe("gitHubViewerPermissions", () => {
  it("offers everything to a viewer who can write to the repository", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: true,
        canDeleteBranch: true,
        canTriage: true,
        canUpdate: true,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [
        "delete-branch",
        "merge",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
        "ready",
        "draft",
        "close",
        "reopen",
      ],
      comment: true,
      resolve: true,
      stackRebase: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
      labels: true,
    });
  });

  it("leaves a passer-by on a repository they can only read nothing but the review", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: false,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [],
      comment: true,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: false,
      labels: false,
    });
  });

  it("lets a triager label without letting them merge or ask for a review", () => {
    const permissions = gitHubViewerPermissions({
      canWrite: false,
      canTriage: true,
      canUpdate: false,
      didAuthor: false,
      autoMergeAllowed: true,
    });
    expect(permissions.labels).toBe(true);
    expect(permissions.requestReviewers).toBe(false);
    expect(permissions.actions).toEqual([]);
  });

  it("keeps an author's own pull request theirs to close, with read access and no more", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: true,
        didAuthor: true,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment"],
      requestReviewers: false,
      labels: false,
    });
  });

  it.effect("uses the permissions carried by the core read without a second request", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.viewerPermissions).toEqual({
        maintainerEdits: false,
        actions: ["ready", "draft", "close", "reopen"],
        comment: true,
        resolve: false,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: false,
        labels: false,
      });
      expect(detail.workflowApprovalsRequired).toBeUndefined();
      expect(detail.checks).toContainEqual({
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      });
      for (const fingerprint of ["broad", "restricted", "broad"]) {
        const scoped = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make("credential"),
              credentialFingerprint: fingerprint,
            }),
          );
        expect(scoped.mergeCapabilities.squash).toBe(fingerprint !== "restricted");
      }
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              comparison: null,
              viewerAccess: { ...coreFields.viewerAccess, canWrite: false, canTriage: false },
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: null,
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open" as const,
              isDraft: false,
              mergeability: "mergeable" as const,
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: null,
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [],
              comments: [],
              commits: [],
            }).pipe(
              Effect.flatMap((detail) =>
                GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                  Effect.map((credential) => ({
                    ...detail,
                    viewerAccess: {
                      ...detail.viewerAccess,
                      mergeCapabilities: {
                        ...detail.viewerAccess.mergeCapabilities,
                        squash: credential?.credentialFingerprint !== "restricted",
                      },
                    },
                  })),
                ),
              ),
            ),
        }),
      ),
    ),
  );

  it.effect("keeps fork workflows awaiting approval out of the passing state", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      expect(
        yield* readChecks({ cwd: "/w", repository: "acme/web", host: "github.com", number: 7 }),
      ).toEqual({ state: detail.state, checks: detail.checks, workflowApprovalsRequired: 1 });
      expect(detail.workflowApprovalsRequired).toBe(1);
      expect(detail.checks).toEqual([
        {
          name: "manual gate",
          status: "action-required",
          description: null,
          url: "https://example.com/manual-gate",
        },
        {
          name: "build",
          status: "success",
          description: null,
          url: null,
        },
        {
          name: "contributor tests",
          status: "action-required",
          description: "A maintainer must approve this workflow before it can run.",
          url: "https://github.com/acme/web/actions/runs/123",
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              mergeability: "mergeable",
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: "passing",
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              comments: [],
              commits: [],
            }),
          // The runs that came with the checks say one waits, so only the approvals are read.
          getPullRequestChecks: () =>
            Effect.succeed({
              state: "open",
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              workflowRuns: { awaitingApproval: true, unfinished: [] },
            }),
          listUnfinishedWorkflowRuns: () => Effect.succeed([]),
          listWorkflowRunsRequiringApproval: () =>
            Effect.succeed([
              {
                pullRequestNumbers: [7],
                id: 123,
                name: "contributor tests",
                url: "https://github.com/acme/web/actions/runs/123",
              },
            ]),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              autoMergeAllowed: true,
            }),
        }),
      ),
    ),
  );
});

const openDetail = {
  ...coreFields,
  number: 7,
  title: "Pull request 7",
  url: "https://github.com/acme/web/pull/7",
  author: null,
  isCrossRepository: true,
  headRepositoryOwner: "acme",
  headSha: "abc123",
  headBranch: "feat/page",
  baseBranch: "main",
  state: "open" as const,
  isDraft: false,
  mergeability: "mergeable" as const,
  reviewDecision: null,
  additions: 1,
  deletions: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  reviewRequestLogins: [],
  hasTeamReviewRequest: false,
  checksState: null,
  labels: [],
  body: "",
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
  checks: [],
  comments: [],
  commits: [],
};

const sameRepositoryChecks = [
  { name: "CodeRabbit", status: "skipped" as const, description: null, url: null },
  {
    name: "lint",
    status: "pending" as const,
    description: null,
    url: "https://github.com/acme/web/actions/runs/201/job/1",
  },
];

const maskedGate = {
  name: "PR gate",
  status: "pending" as const,
  description: "Waiting for a newer workflow run.",
  url: null,
  required: true,
};

it.effect("keeps failed unfinished workflow reads visible as unavailable checks", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
    expect(detail.checks).toMatchObject([{ placeholder: true, status: "pending" }]);
    expect(detail.workflowApprovalsRequired).toBe(0);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        getPullRequestDetail: () => Effect.succeed(openDetail),
        listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
        listUnfinishedWorkflowRuns: () =>
          Effect.fail(
            new GitHubPullRequestReadError({
              cwd: "/w",
              operation: "listUnfinishedWorkflowRuns",
              cause: "incomplete",
            }),
          ),
      }),
    ),
  ),
);

const actionsRefusal = (status: 403 | 404 | 500) =>
  status === 404
    ? new GitHubRequestPolicy.GitHubApiNotFoundError({ host: "github.com", operation: "runs" })
    : new GitHubRequestPolicy.GitHubApiResponseError({
        host: "github.com",
        operation: "runs",
        status,
      });

it.effect.each([
  { status: 403, placeholders: 0 },
  { status: 404, placeholders: 0 },
  { status: 500, placeholders: 2 },
] as const)(
  "leaves $placeholders placeholder checks when GitHub answers the Actions runs with $status",
  ({ status, placeholders }) =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(detail.checks.filter((check) => check.placeholder !== true)).toEqual(
        sameRepositoryChecks,
      );
      expect(detail.checks.filter((check) => check.placeholder === true)).toHaveLength(
        placeholders,
      );
      // Nobody read whether a workflow awaits approval, so the count stays unknown, not zero.
      expect(detail.workflowApprovalsRequired).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          getPullRequestDetail: () =>
            Effect.succeed({ ...openDetail, checks: sameRepositoryChecks }),
          listUnfinishedWorkflowRuns: () => Effect.fail(actionsRefusal(status)),
          listWorkflowRunsRequiringApproval: () =>
            Effect.fail(
              new GitHubPullRequestReadError({
                cwd: "/w",
                operation: "listWorkflowRunsRequiringApproval",
                cause: actionsRefusal(status),
              }),
            ),
        }),
      ),
    ),
);

const wrapped = (cause: unknown) =>
  new GitHubPullRequestReadError({ cwd: "/w", operation: "runs", cause });

const readWithActionsFailures = (failures: {
  readonly approvals: GitHubPullRequestApiError | null;
  readonly unfinished: GitHubPullRequestApiError | null;
}) =>
  Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        getPullRequestDetail: () => Effect.succeed(openDetail),
        listWorkflowRunsRequiringApproval: () =>
          failures.approvals === null ? Effect.succeed([]) : Effect.fail(failures.approvals),
        listUnfinishedWorkflowRuns: () =>
          failures.unfinished === null ? Effect.succeed([]) : Effect.fail(failures.unfinished),
      }),
    ),
  );

it.effect.each(["approvals", "unfinished"] as const)(
  "reports a rate limit wrapped by the %s read instead of a placeholder check",
  (read) =>
    Effect.gen(function* () {
      const retryAt = 1_900_000_000_000;
      const limited = wrapped(
        new GitHubRequestPolicy.GitHubApiRateLimitError({
          host: "github.com",
          operation: "runs",
          retryAt,
        }),
      );
      const failure = yield* Effect.flip(
        readWithActionsFailures({ approvals: null, unfinished: null, [read]: limited }),
      );
      expect(failure).toMatchObject({
        reason: "rate-limited",
        retryAt,
        detail: expect.stringContaining(
          `Retry at ${DateTime.formatIso(DateTime.makeUnsafe(retryAt))}`,
        ),
      });
    }),
);

it.effect.each([403, 404] as const)(
  "stands on the check runs alone when a %s arrives bare from approvals or wrapped from runs",
  (status) =>
    Effect.gen(function* () {
      const detail = yield* readWithActionsFailures({
        approvals: actionsRefusal(status),
        unfinished: wrapped(actionsRefusal(status)),
      });
      expect(detail.checks.filter((check) => check.placeholder === true)).toEqual([]);
      expect(detail.workflowApprovalsRequired).toBeUndefined();
    }),
);

it.effect("adds unstarted same-repository workflow runs as pending, not as approvals", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      ...sameRepositoryChecks,
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
        // A queued run stands for jobs that do not exist yet, so it is marked as no real job.
        synthetic: true,
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () =>
          Effect.succeed({ ...openDetail, isCrossRepository: false, checks: sameRepositoryChecks }),
        // Run 201 is represented by its running job; run 202 is queued before any job exists.
        listUnfinishedWorkflowRuns: () =>
          Effect.succeed([
            {
              pullRequestNumbers: [],
              id: 201,
              name: "Lint",
              url: "https://github.com/acme/web/actions/runs/201",
            },
            {
              pullRequestNumbers: [],
              id: 202,
              name: "CI",
              url: "https://github.com/acme/web/actions/runs/202",
            },
          ]),
        listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

it.effect("asks for no workflow runs when they came with the checks", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
    const detail = yield* provider.getChangeRequest(input);
    expect(detail.checks).toMatchObject([
      ...sameRepositoryChecks,
      { name: "CI", status: "pending", synthetic: true },
    ]);
    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail).not.toHaveProperty("workflowRuns");
    const readChecks = provider.getChangeRequestChecks;
    if (readChecks === undefined) return yield* Effect.die("checks read missing");
    expect(yield* readChecks(input)).toEqual({
      state: "open",
      checks: detail.checks,
      workflowApprovalsRequired: 0,
    });
  }).pipe(
    Effect.provide(
      // The run lists are not mocked, so reading them would die.
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        ...(() => {
          const read = () =>
            Effect.succeed({
              ...openDetail,
              checks: sameRepositoryChecks,
              workflowRuns: {
                awaitingApproval: false,
                unfinished: [
                  {
                    pullRequestNumbers: [],
                    id: 202,
                    name: "CI",
                    url: "https://github.com/acme/web/actions/runs/202",
                  },
                ],
              },
            });
          return { getPullRequestDetail: read, getPullRequestChecks: read };
        })(),
      }),
    ),
  ),
);

it.effect(
  "hands what the detail read says about checks still going to the change request alone",
  () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
      const detail = yield* provider.getChangeRequest(input);
      expect(detail.checksInProgress).toBe(true);
      expect(detail.checksTruncated).toBe(true);
      expect(detail.supersededGateIds).toEqual({ "PR gate": "CR_2823" });

      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      expect(yield* readChecks(input)).toEqual({
        state: "open",
        checks: [maskedGate],
        workflowApprovalsRequired: 0,
      });
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...openDetail,
              checksState: "pending",
              checks: [maskedGate],
              checksInProgress: true,
              checksTruncated: true,
              supersededGateIds: { "PR gate": "CR_2823" },
            }),
          getPullRequestChecks: () => Effect.succeed({ ...openDetail, checks: [maskedGate] }),
          listUnfinishedWorkflowRuns: () => Effect.succeed([]),
          listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              autoMergeAllowed: true,
            }),
        }),
      ),
    ),
);

it.effect("discovers workflow approval for a same-repository bot pull request", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBe(1);
    expect(detail.checks).toEqual([
      {
        name: "bot tests",
        status: "action-required",
        description: "A maintainer must approve this workflow before it can run.",
        url: "https://github.com/acme/web/actions/runs/123",
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () => Effect.succeed({ ...openDetail, isCrossRepository: false }),
        listUnfinishedWorkflowRuns: () => Effect.succeed([]),
        listWorkflowRunsRequiringApproval: () =>
          Effect.succeed([
            {
              pullRequestNumbers: [7],
              id: 123,
              name: "bot tests",
              url: "https://github.com/acme/web/actions/runs/123",
            },
          ]),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

it.effect("keeps an unsafe workflow approval scope visible as unknown", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBeUndefined();
    expect(detail.checks).toEqual([
      {
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () => Effect.succeed(openDetail),
        listUnfinishedWorkflowRuns: () => Effect.succeed([]),
        listWorkflowRunsRequiringApproval: () =>
          Effect.fail(
            new GitHubWorkflowApprovalRefusedError({
              cwd: "/w",
              number: 7,
              reason: "head-not-unique",
              observedCount: 2,
              limit: 1_000,
            }),
          ),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

describe("getViewerPermissions", () => {
  const access = {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  };

  const layerWithDetail = (
    detail: Effect.Effect<GitHubPullRequestCore, GitHubPullRequestApiError>,
    onDetail: (allowReserve: boolean) => void = () => {},
  ) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      revalidateChecks: (_input, read) => read,
      getPullRequestDetail: () =>
        SourceControlRateLimit.Interactive.pipe(
          Effect.tap((allowReserve) => Effect.sync(() => onDetail(allowReserve))),
          Effect.flatMap(() => detail),
        ),
      getViewerAccess: () => Effect.die("Unexpected access read"),
    });

  it.effect("answers access and update-branch from the one detail read", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).toContain("update-branch");
      expect(permissions.updateMethods).toEqual(["merge", "rebase"]);
      expect(permissions.headSha).toBe("abc123");
    }).pipe(
      Effect.provide(
        layerWithDetail(
          Effect.succeed({ ...openDetail, comparison: { behindBy: 3, viewerCanUpdate: true } }),
        ),
      ),
    ),
  );

  it.effect("still answers from the light access read when the detail read fails", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).not.toContain("update-branch");
    }).pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubPullRequestReadError({
                cwd: "/w",
                operation: "getPullRequestDetail",
                cause: new Error("head changed"),
              }),
            ),
          getViewerAccess: () => Effect.succeed(access),
        }),
      ),
    ),
  );

  it.effect("withholds update-branch where GitHub could not compare the branch", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).not.toContain("update-branch");
      expect(permissions.updateMethods).toBeUndefined();
      expect(permissions.actions).toContain("merge");
    }).pipe(Effect.provide(layerWithDetail(Effect.succeed({ ...openDetail, comparison: null })))),
  );
});

describe("getChangeRequestActivity", () => {
  const dismissedReview = (body: string) => ({
    id: "PRR_1",
    kind: "review" as const,
    author: { login: "macroscopeapp", name: null, avatarUrl: null },
    body,
    createdAt: "2026-07-03T00:00:00Z",
    editedAt: "2026-07-04T00:00:00Z",
    url: null,
    path: null,
    reviewState: "DISMISSED",
  });
  const threadComments: GitHubReviewThreadComments = {
    comments: [],
    dismissalsByReviewId: new Map([["PRR_1", "Dismissing prior approval to re-evaluate 9b66581"]]),
    reviewThreads: [],
    commentCount: 0,
    truncated: false,
    reviewThreadsTruncated: false,
    reviewers: [],
    botLogins: new Set(["macroscopeapp"]),
    viewer: { canUpdate: true, didAuthor: false },
  };
  const layerFor = (body: string, truncated = false) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      revalidateChecks: (_input, read) => read,
      getPullRequestActivity: () =>
        Effect.succeed({
          author: null,
          comments: [dismissedReview(body)],
          truncated,
        }),
      listReviewThreadComments: () => Effect.succeed(threadComments),
    });
  const readActivity = Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequestActivity({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  });

  it.effect("does not certify tail-only truncation when top-level reviews are missing", () =>
    readActivity.pipe(
      Effect.map((activity) => {
        expect(activity.commentsTruncated).toBe(true);
        expect(activity.reviewThreadsTruncated).toBeUndefined();
      }),
      Effect.provide(layerFor("review", true)),
    ),
  );

  it.effect("fills a marker-only dismissed review with the timeline's reason", () =>
    readActivity.pipe(
      Effect.map((activity) => {
        expect(activity.comments[0]?.body).toBe("Dismissing prior approval to re-evaluate 9b66581");
        expect(activity.comments[0]?.author?.isBot).toBe(true);
        expect(activity.comments[0]?.editedAt).toBe("2026-07-04T00:00:00Z");
      }),
      Effect.provide(layerFor("<!-- Macroscope (Approvability) review body marker -->")),
    ),
  );

  const failingThreadRead = (error: GitHubPullRequestApiError) =>
    Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
      getPullRequestActivity: () =>
        Effect.succeed({ author: null, comments: [dismissedReview("review")], truncated: false }),
      listReviewThreadComments: () => Effect.fail(error),
    });
  const retryAt = 1_900_000_000_000;

  it.effect.each([
    {
      name: "rate limit",
      error: new GitHubRequestPolicy.GitHubApiRateLimitError({
        host: "github.com",
        operation: "listReviewThreadComments",
        resource: "graphql",
        retryAt,
      }),
    },
    {
      name: "rate-limit pause",
      error: new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: "github.com",
        resource: "graphql",
        retryAt,
      }),
    },
    {
      name: "rate limit inside a read error",
      error: new GitHubPullRequestReadError({
        cwd: "/w",
        operation: "listReviewThreadComments",
        cause: new GitHubRequestPolicy.GitHubApiRateLimitError({
          host: "github.com",
          operation: "listReviewThreadComments",
          resource: "graphql",
          retryAt,
        }),
      }),
    },
  ])("fails rate-limited when the review-thread read hits a $name", ({ error }) =>
    readActivity.pipe(
      Effect.flip,
      Effect.map((failure) =>
        expect(failure).toMatchObject({
          reason: "rate-limited",
          retryAt,
          rateLimitResource: "graphql",
          detail: expect.stringContaining(
            `Retry at ${DateTime.formatIso(DateTime.makeUnsafe(retryAt))}`,
          ),
        }),
      ),
      Effect.provide(failingThreadRead(error)),
    ),
  );

  it.effect("keeps the conversation and says so when the review threads cannot be read", () =>
    readActivity.pipe(
      Effect.map((activity) => {
        expect(activity.comments.map((comment) => comment.id)).toEqual(["PRR_1"]);
        expect(activity).toMatchObject({
          reviewThreadsUnavailable: true,
          commentsTruncated: true,
          reviewThreads: [],
        });
        // Nobody read the reviewers, so none are claimed.
        expect(activity.reviewers).toBeUndefined();
      }),
      Effect.provide(
        failingThreadRead(
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: "github.com",
            operation: "listReviewThreadComments",
            status: 500,
          }),
        ),
      ),
    ),
  );

  it.effect("does not flag review threads it read", () =>
    readActivity.pipe(
      Effect.map((activity) => expect(activity.reviewThreadsUnavailable).toBeUndefined()),
      Effect.provide(layerFor("review")),
    ),
  );
});

describe("loginAvatarUrl", () => {
  it("refuses anything that is not a login, rather than building a URL out of it", () => {
    for (const login of ["../../etc", "a b", "-leading", "x".repeat(40), ""]) {
      expect(loginAvatarUrl(login, "github.com")).toBeNull();
    }
  });
});

describe("listChangeRequests", () => {
  it.effect("counts a team review request as the viewer's only on search rows", () =>
    Effect.gen(function* () {
      const teamOnly = {
        number: 1,
        title: "Change",
        url: "https://github.com/acme/web/pull/1",
        author: null,
        headBranch: "feature",
        baseBranch: "main",
        state: "open" as const,
        isDraft: false,
        mergeability: "mergeable" as const,
        additions: 0,
        deletions: 0,
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        reviewRequestLogins: ["someone-else"],
        hasTeamReviewRequest: true,
        labels: [],
        reviewDecision: null,
        checksState: null,
      };
      const list = (continues: boolean, involvement: "all" | "reviewing") =>
        make.pipe(
          Effect.provide(
            Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
              listPullRequests: (input) => {
                expect(input.brief).toBe(true);
                return Effect.succeed({ items: [teamOnly], truncated: false, continues });
              },
            }),
          ),
          Effect.flatMap((provider) =>
            provider.listChangeRequests({
              cwd: "/w",
              host: "github.com",
              repository: "acme/web",
              state: "open",
              involvement,
              viewer: "Viewer",
              limit: 50,
              brief: true,
            }),
          ),
        );
      const searched = yield* list(true, "reviewing");
      expect(searched.items[0]!.reviewRequestLogins).toEqual(["someone-else", "Viewer"]);
      const all = yield* list(true, "all");
      expect(all.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
      // The listing fallback keeps any team's request; it cannot say the team is the viewer's.
      const listed = yield* list(false, "reviewing");
      expect(listed.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
    }),
  );
});

describe("respondToThread", () => {
  const thread = {
    cwd: "/w",
    repository: "acme/web",
    host: "github.com",
    number: 7,
    threadId: "PRRT_1",
  };
  const respond = (
    input: { readonly body?: string; readonly resolved?: boolean },
    options: { readonly foreign?: boolean; readonly resolveFails?: boolean } = {},
  ) => {
    const calls: Array<string> = [];
    const refused = (operation: string) =>
      new GitHubRequestPolicy.GitHubApiResponseError({
        host: "github.com",
        operation,
        status: 502,
      });
    return make.pipe(
      Effect.provide(
        Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
          requireReviewThread: () =>
            options.foreign === true
              ? Effect.fail(refused("requireReviewThread"))
              : Effect.sync(() => void calls.push("check")),
          replyToReviewThread: () => Effect.sync(() => void calls.push("reply")),
          setReviewThreadResolution: () =>
            options.resolveFails === true
              ? Effect.fail(refused("setReviewThreadResolution"))
              : Effect.sync(() => void calls.push("resolve")),
        }),
      ),
      Effect.flatMap((provider) => provider.respondToThread({ ...thread, ...input })),
      Effect.result,
      Effect.map((result) => ({ result, calls })),
    );
  };

  it.effect("checks the thread once, then replies and resolves", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* respond({ body: "Fixed.", resolved: true });
      expect(result._tag).toBe("Success");
      expect(calls).toEqual(["check", "reply", "resolve"]);
    }),
  );

  it.effect("writes nothing to a thread that fails the subject check", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* respond(
        { body: "Fixed.", resolved: true },
        { foreign: true },
      );
      expect(result).toMatchObject({ failure: { operation: "replyToThread" } });
      expect(calls).toEqual([]);
    }),
  );

  it.effect(
    "names the resolution when only it failed, so the caller knows the reply went out",
    () =>
      Effect.gen(function* () {
        const { result, calls } = yield* respond(
          { body: "Fixed.", resolved: true },
          { resolveFails: true },
        );
        expect(result).toMatchObject({ failure: { operation: "setThreadResolution" } });
        expect(calls).toEqual(["check", "reply"]);
      }),
  );

  it.effect(
    "directs unauthenticated requirements and repository access hints to Settings → General → System",
    () =>
      Effect.gen(function* () {
        const provider = yield* make;
        const unauthenticated = provider.unavailableRequirement?.unauthenticated ?? "";
        expect(unauthenticated).toContain("sourceControlHosts.github");
        expect(unauthenticated).toContain("Settings → General → System");
        expect(unauthenticated).not.toContain("Source control & issues");

        for (const credential of ["settings", "gh"] as const) {
          const withNotFound = yield* make.pipe(
            Effect.provide(
              Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
                getPullRequestDetail: () =>
                  Effect.fail(
                    new GitHubRequestPolicy.GitHubApiNotFoundError({
                      host: "github.com",
                      operation: "getPullRequestDetail",
                      credential,
                    }),
                  ),
              }),
            ),
          );
          const error = yield* Effect.flip(
            withNotFound.getChangeRequest({
              cwd: "/w",
              repository: "acme/web",
              host: "github.com",
              number: 7,
            }),
          );
          expect(error.accessHint).toContain("sourceControlHosts.github");
          expect(error.accessHint).toContain("Settings → General → System");
          expect(error.accessHint).not.toContain("Source control & issues");
        }
      }).pipe(Effect.provide(Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({}))),
  );
});

describe("forgetChangeRequestReads", () => {
  it.effect(
    "bypasses revalidateChecks for the forgotten PR, repository, or all scopes and fetches fresh data",
    () =>
      Effect.gen(function* () {
        let revalidated = 0;
        let freshReads = 0;
        const cachedChecks = new Map<string, "pending" | "success">();
        let hostStatus: "pending" | "success" = "pending";

        const provider = yield* make.pipe(
          Effect.provide(
            Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
              revalidateChecks: (input, read) => {
                revalidated++;
                const key = `${input.repository}#${input.number}`;
                const held = cachedChecks.get(key);
                if (held !== undefined) {
                  return Effect.succeed({
                    state: "open" as const,
                    checks: [{ name: "ci", status: held, description: null, url: null }],
                    workflowApprovalsRequired: 0,
                  });
                }
                return read.pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => {
                      const status = result.checks[0]?.status;
                      if (status === "pending" || status === "success") {
                        cachedChecks.set(key, status);
                      }
                    }),
                  ),
                );
              },
              getPullRequestChecks: () =>
                Effect.sync(() => {
                  freshReads++;
                  return {
                    state: "open" as const,
                    isCrossRepository: false,
                    headRepositoryOwner: "acme",
                    headSha: "abc123",
                    headBranch: "feat/fresh",
                    checks: [{ name: "ci", status: hostStatus, description: null, url: null }],
                    workflowRuns: { awaitingApproval: false, unfinished: [] },
                  };
                }),
            }),
          ),
        );

        const readChecks = provider.getChangeRequestChecks!;
        const forget = provider.forgetChangeRequestReads!;
        const pr7 = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
        const pr8 = { cwd: "/w", repository: "acme/web", host: "github.com", number: 8 };
        const other = { cwd: "/w", repository: "acme/api", host: "github.com", number: 1 };

        // Initial reads populate the conditional revalidator cache.
        expect((yield* readChecks(pr7)).checks[0]?.status).toBe("pending");
        expect((yield* readChecks(pr8)).checks[0]?.status).toBe("pending");
        expect((yield* readChecks(other)).checks[0]?.status).toBe("pending");
        expect(revalidated).toBe(3);
        expect(freshReads).toBe(3);

        // Host flips to success; without forget, revalidateChecks serves the cached pending status.
        hostStatus = "success";
        expect((yield* readChecks(pr7)).checks[0]?.status).toBe("pending");
        expect(revalidated).toBe(4);
        expect(freshReads).toBe(3);

        // PR-scoped forget bypasses revalidateChecks only for pr7 (case-insensitive repo).
        yield* forget({ repository: "ACME/WEB", number: 7 });
        expect((yield* readChecks(pr7)).checks[0]?.status).toBe("success");
        expect(revalidated).toBe(4);
        expect(freshReads).toBe(4);
        // Unrelated PRs still go through revalidateChecks.
        expect((yield* readChecks(pr8)).checks[0]?.status).toBe("pending");
        expect(revalidated).toBe(5);
        expect(freshReads).toBe(4);
        // Subsequent read for pr7 resumes using revalidateChecks once refreshed.
        expect((yield* readChecks(pr7)).checks[0]?.status).toBe("pending");
        expect(revalidated).toBe(6);

        // Repo-scoped forget bypasses all PRs in acme/web, leaving acme/api untouched.
        yield* forget({ repository: "acme/web" });
        expect((yield* readChecks(pr8)).checks[0]?.status).toBe("success");
        expect((yield* readChecks(other)).checks[0]?.status).toBe("pending");
        expect(revalidated).toBe(7);
        expect(freshReads).toBe(5);

        // Omitted scope forgets all repositories.
        yield* forget();
        expect((yield* readChecks(other)).checks[0]?.status).toBe("success");
        expect(revalidated).toBe(7);
        expect(freshReads).toBe(6);
      }),
  );
});

import * as Schema from "effect/Schema";
import { removeAgentCredits } from "@hobotnica/source-control-core/server/mergeMessage";
import { runGitHubStackAction } from "./githubStackActions.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import { type PullRequestAction, type PullRequestMergeMethod } from "@hobotnica/contracts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { type PullRequestActionSummary } from "./pullRequestMutations.graphql.ts";
import * as SourceControlHost from "@hobotnica/source-control-core/server/SourceControlHost";
import {
  buildReviewSubmission,
  buildReviewerRequest,
  toPullRequestActionSummary,
  buildLabelRequest,
  IMMEDIATELY_MERGEABLE,
} from "./gitHubPullRequestJson.ts";

import {
  GitHubBranchDeletionRefusedError,
  GitHubWorkflowApprovalHeadChangedError,
  GitHubWorkflowApprovalHeadUnavailableError,
} from "./gitHubPullRequestApiErrors.ts";
import type { GitHubPullRequestApi } from "./GitHubPullRequestApi.ts";
import {
  isGraphQlClientError,
  toleratingMissingPullRef,
  type ApiContext,
} from "./gitHubPullRequestApiContext.ts";
import { requireValidatedGitHubRepository } from "./gitHubJsonHelpers.ts";
import { PullRequestActionState } from "./pullRequestReads.graphql.ts";

const decodePullRequestActionState = Schema.decodeUnknownEffect(PullRequestActionState.result);

// GitHub has no fast-forward-only merge; the service refuses methods a host does not advertise.
const GRAPHQL_MERGE_METHODS: Partial<
  Record<PullRequestMergeMethod, "MERGE" | "SQUASH" | "REBASE">
> = { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" };

export function makePullRequestMutations(
  context: ApiContext,
  reads: Pick<
    GitHubPullRequestApi["Service"],
    "getPullRequestDetail" | "listWorkflowRunsRequiringApproval"
  >,
) {
  const {
    api,
    appAccess,
    client,
    fileSystem,
    found,
    graphql,
    httpClient,
    policy,
    pullRequestNodeId,
    requireThreadOfPullRequest,
    sourceControlHost,
  } = context;
  const { getPullRequestDetail, listWorkflowRunsRequiringApproval } = reads;
  const simpleActionMutations = {
    "disable-auto-merge": (pullRequestId: string) =>
      client
        .DisablePullRequestAutoMerge({ pullRequestId })
        .pipe(Effect.map((result) => result.disablePullRequestAutoMerge?.pullRequest)),
    ready: (pullRequestId: string) =>
      client
        .MarkPullRequestReadyForReview({ pullRequestId })
        .pipe(Effect.map((result) => result.markPullRequestReadyForReview?.pullRequest)),
    draft: (pullRequestId: string) =>
      client
        .ConvertPullRequestToDraft({ pullRequestId })
        .pipe(Effect.map((result) => result.convertPullRequestToDraft?.pullRequest)),
    close: (pullRequestId: string) =>
      client
        .ClosePullRequest({ pullRequestId })
        .pipe(Effect.map((result) => result.closePullRequest?.pullRequest)),
    reopen: (pullRequestId: string) =>
      client
        .ReopenPullRequest({ pullRequestId })
        .pipe(Effect.map((result) => result.reopenPullRequest?.pullRequest)),
  } satisfies Partial<Record<PullRequestAction, unknown>>;

  /** The mutation already landed, so a reply that does not decode only loses the summary. */
  const actionSummary = <E, R>(
    effect: Effect.Effect<PullRequestActionSummary | null | undefined, E, R>,
  ) =>
    effect.pipe(
      Effect.map(toPullRequestActionSummary),
      Effect.catchIf(
        (error) => isGraphQlClientError(error) && error.reason._tag === "DecodeError",
        () => Effect.void,
      ),
    );

  return {
    setReviewerRequest: Effect.fn("GitHubPullRequestApi.setReviewerRequest")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "setReviewerRequest");
      return yield* api
        .rest({
          host: input.host,
          operation: "setReviewerRequest",
          method: input.requested ? "POST" : "DELETE",
          path: `${apiPath}/pulls/${input.number}/requested_reviewers`,
          body: buildReviewerRequest(input.reviewers),
        })
        .pipe(Effect.asVoid);
    }),

    setLabels: Effect.fn("GitHubPullRequestApi.setLabels")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "setLabels");
      const issue = `${apiPath}/issues/${input.number}/labels`;
      if (input.applied) {
        return yield* api
          .rest({
            host: input.host,
            operation: "setLabels",
            method: "POST",
            path: issue,
            body: buildLabelRequest(input.labels),
          })
          .pipe(Effect.asVoid);
      }
      return yield* Effect.forEach(
        input.labels,
        (label) =>
          api.rest({
            host: input.host,
            operation: "setLabels",
            method: "DELETE",
            path: `${issue}/${encodeURIComponent(label)}`,
          }),
        { concurrency: 1, discard: true },
      );
    }),

    runPullRequestAction: Effect.fn("GitHubPullRequestApi.runPullRequestAction")(function (input) {
      if (input.action === "delete-branch") {
        return Effect.gen(function* () {
          if (input.stackNumber !== undefined) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "stack",
            });
          }
          const { owner, name } = yield* requireValidatedGitHubRepository(
            input,
            "deletePullRequestBranch",
          );
          const target = { ...input, operation: "deletePullRequestBranch" };
          const branch = yield* client
            .PullRequestBranchToDelete({ owner, name, number: input.number })
            .pipe(
              graphql({ ...target, allowReserve: true }),
              Effect.map((result) => result.repository?.pullRequest ?? null),
              Effect.flatMap(found(target)),
            );
          if (branch.state === "OPEN") {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "open-pr",
            });
          }
          const repositoryId = branch.headRepository?.id;
          if (!repositoryId || !branch.headRefName || !branch.headRefOid) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "source-unavailable",
            });
          }
          if (branch.headRefName === branch.baseRefName) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "unsafe-branch",
            });
          }
          const ref = `refs/heads/${branch.headRefName}`;
          const source = yield* client
            .PullRequestSourceBranch({ repositoryId, ref })
            .pipe(graphql({ ...target, allowReserve: true }));
          const repository = source.node?.__typename === "Repository" ? source.node : null;
          if (repository === null) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "source-unavailable",
            });
          }
          if (repository.ref === null) return;
          if (
            repository.defaultBranchRef === null ||
            branch.headRefName === repository.defaultBranchRef.name
          ) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "unsafe-branch",
            });
          }
          if (repository.ref.target?.oid !== branch.headRefOid) {
            return yield* new GitHubBranchDeletionRefusedError({
              number: input.number,
              reason: "head-changed",
            });
          }
          yield* client
            .DeletePullRequestBranch({
              input: {
                repositoryId,
                refUpdates: [
                  {
                    name: ref,
                    beforeOid: branch.headRefOid,
                    afterOid: "0000000000000000000000000000000000000000",
                  },
                ],
              },
            })
            .pipe(graphql(target));
        });
      }
      if (input.stackNumber !== undefined) {
        const stackNumber = input.stackNumber;
        const target = { ...input, operation: "runPullRequestAction" };
        // A stack auto-merge request sits on the layer it was armed on and covers those below.
        if (input.action === "disable-auto-merge")
          return pullRequestNodeId(target).pipe(
            Effect.flatMap((pullRequestId) =>
              actionSummary(
                client
                  .DisableStackAutoMerge({ pullRequestId })
                  .pipe(Effect.map((result) => result.disablePullRequestAutoMerge?.pullRequest)),
              ).pipe(graphql(target)),
            ),
          );
        const stackAction = (action: typeof input.action) =>
          runGitHubStackAction({ ...input, action, stackNumber }).pipe(
            Effect.provideService(GitHubRest.GitHubRest, api),
            Effect.provideService(GitHubAppAccess.GitHubAppAccess, appAccess),
            Effect.provideService(GitHubRequestPolicy.GitHubRequestPolicy, policy),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(SourceControlHost.SourceControlHost, sourceControlHost),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
        if (input.action !== "enable-auto-merge") return stackAction(input.action);
        const expectedHeadOid = input.expectedStackHeads?.find(
          (layer) => layer.number === input.number,
        )?.headSha;
        return stackAction("enable-auto-merge").pipe(
          Effect.andThen(pullRequestNodeId(target)),
          Effect.flatMap((pullRequestId) =>
            actionSummary(
              client
                .EnablePullRequestAutoMerge({
                  input: {
                    pullRequestId,
                    mergeMethod: GRAPHQL_MERGE_METHODS[input.mergeMethod ?? "merge"] ?? "MERGE",
                    ...(expectedHeadOid === undefined ? {} : { expectedHeadOid }),
                    includeStack: true,
                  },
                })
                .pipe(Effect.map((result) => result.enablePullRequestAutoMerge?.pullRequest)),
            ).pipe(graphql(target)),
          ),
          // Like `gh pr merge --auto`: a stack that can merge now merges, re-pinned to its heads.
          Effect.catchIf(
            (error) =>
              error._tag === "GitHubApiResponseError" &&
              (error.githubErrors ?? []).some((message) => message.includes("already mergeable")),
            () => stackAction("merge"),
          ),
        );
      }
      if (input.action === "revert") {
        return pullRequestNodeId({ ...input, operation: "revertPullRequest" }).pipe(
          Effect.flatMap((pullRequestId) =>
            client
              .RevertPullRequest({ pullRequestId })
              .pipe(graphql({ ...input, operation: "revertPullRequest" })),
          ),
          Effect.asVoid,
        );
      }
      if (input.action === "approve-workflows") {
        return requireValidatedGitHubRepository(input, "approveWorkflowRun").pipe(
          Effect.flatMap(({ apiPath }) =>
            getPullRequestDetail(input).pipe(
              Effect.flatMap((detail) => {
                if (detail.headSha == null || detail.headRepositoryOwner == null) {
                  return Effect.fail(
                    new GitHubWorkflowApprovalHeadUnavailableError({
                      cwd: input.cwd,
                      number: input.number,
                    }),
                  );
                }
                const expectedHeadSha = detail.headSha;
                const expectedHeadBranch = detail.headBranch;
                const expectedHeadRepositoryOwner = detail.headRepositoryOwner;
                return listWorkflowRunsRequiringApproval({
                  ...input,
                  headSha: expectedHeadSha,
                  headBranch: expectedHeadBranch,
                  headRepositoryOwner: expectedHeadRepositoryOwner,
                  isCrossRepository: detail.isCrossRepository === true,
                }).pipe(
                  Effect.flatMap((runs) =>
                    Effect.forEach(
                      runs,
                      (run) =>
                        getPullRequestDetail(input).pipe(
                          Effect.flatMap((current) => {
                            if (current.headSha == null || current.headRepositoryOwner == null) {
                              return Effect.fail(
                                new GitHubWorkflowApprovalHeadUnavailableError({
                                  cwd: input.cwd,
                                  number: input.number,
                                }),
                              );
                            }
                            if (
                              current.isCrossRepository !== detail.isCrossRepository ||
                              current.headSha !== expectedHeadSha ||
                              current.headBranch !== expectedHeadBranch ||
                              current.headRepositoryOwner.toLowerCase() !==
                                expectedHeadRepositoryOwner.toLowerCase()
                            ) {
                              return Effect.fail(
                                new GitHubWorkflowApprovalHeadChangedError({
                                  cwd: input.cwd,
                                  number: input.number,
                                }),
                              );
                            }
                            return listWorkflowRunsRequiringApproval({
                              ...input,
                              headSha: current.headSha,
                              headBranch: current.headBranch,
                              headRepositoryOwner: current.headRepositoryOwner,
                              isCrossRepository: detail.isCrossRepository === true,
                            });
                          }),
                          Effect.flatMap((currentRuns) =>
                            currentRuns.some((current) => current.id === run.id)
                              ? api
                                  .rest({
                                    host: input.host,
                                    operation: "approveWorkflowRun",
                                    method: "POST",
                                    path: `${apiPath}/actions/runs/${run.id}/approve`,
                                    discardSuccessBody: true,
                                  })
                                  .pipe(Effect.asVoid)
                              : Effect.void,
                          ),
                        ),
                      { concurrency: 1, discard: true },
                    ),
                  ),
                );
              }),
            ),
          ),
        );
      }
      const action = input.action;
      if (action in simpleActionMutations) {
        const mutate = simpleActionMutations[action as keyof typeof simpleActionMutations];
        return pullRequestNodeId({ ...input, operation: "runPullRequestAction" }).pipe(
          Effect.flatMap((pullRequestId) =>
            actionSummary(mutate(pullRequestId)).pipe(
              graphql({ ...input, operation: "runPullRequestAction" }),
            ),
          ),
        );
      }
      return Effect.gen(function* () {
        const { owner, name } = yield* requireValidatedGitHubRepository(
          input,
          "runPullRequestAction",
        );
        // Fresh head and merge-queue state determine the mutation's revision and route.
        const target = { ...input, operation: "runPullRequestAction" };
        const state = yield* client
          .PullRequestActionState({
            owner,
            name,
            number: input.number,
            headRef: `refs/pull/${input.number}/head`,
            comparison: action === "update-branch",
          })
          .pipe(
            toleratingMissingPullRef(decodePullRequestActionState),
            graphql({ ...target, allowReserve: true }),
            Effect.map((result) => result.repository?.pullRequest ?? null),
            Effect.flatMap(found(target)),
          );
        if (action === "update-branch") {
          if (state.baseRef?.compare?.behindBy === 0) return;
          return yield* client
            .UpdatePullRequestBranch({
              pullRequestId: state.id,
              expectedHeadOid: state.headRefOid,
              updateMethod: input.updateMethod === "rebase" ? "REBASE" : "MERGE",
            })
            .pipe(
              Effect.map((result) => result.updatePullRequestBranch?.pullRequest),
              actionSummary,
              graphql(target),
            );
        }
        let body: string | undefined;
        let expectedHead: string | undefined;
        if (input.removeAgentCreditsOnMerge === true && input.mergeMethod !== "rebase") {
          const message = yield* client
            .PullRequestMergeMessage({
              owner,
              name,
              number: input.number,
              method: input.mergeMethod === "squash" ? "SQUASH" : "MERGE",
            })
            .pipe(
              graphql({ ...target, allowReserve: true }),
              Effect.map((result) => result.repository?.pullRequest ?? null),
              Effect.flatMap(found(target)),
            );
          // GitHub's merge queue chooses its own message and ignores custom text.
          if (!message.isMergeQueueEnabled) {
            const cleaned = removeAgentCredits(message.viewerMergeBodyText);
            if (cleaned !== message.viewerMergeBodyText) {
              body = cleaned;
              expectedHead = message.headRefOid;
            }
          }
        }
        // Merge queues always use auto-merge. A PR that became ready since detail loaded
        // merges directly, matching `gh pr merge --auto`.
        const auto =
          state.isMergeQueueEnabled === true ||
          (action === "enable-auto-merge" &&
            !IMMEDIATELY_MERGEABLE.has(state.mergeStateStatus?.toUpperCase() ?? ""));
        const merge = {
          pullRequestId: state.id,
          mergeMethod: GRAPHQL_MERGE_METHODS[input.mergeMethod ?? "merge"] ?? "MERGE",
          ...((input.expectedHeadSha ?? expectedHead) === undefined
            ? {}
            : { expectedHeadOid: input.expectedHeadSha ?? expectedHead }),
          ...(body === undefined ? {} : { commitBody: body }),
        };
        return yield* actionSummary(
          auto
            ? client
                .EnablePullRequestAutoMerge({ input: merge })
                .pipe(Effect.map((result) => result.enablePullRequestAutoMerge?.pullRequest))
            : client
                .MergePullRequest({ input: merge })
                .pipe(Effect.map((result) => result.mergePullRequest?.pullRequest)),
        ).pipe(graphql(target));
      });
    }),

    commentOnPullRequest: Effect.fn("GitHubPullRequestApi.commentOnPullRequest")(function (input) {
      return pullRequestNodeId({ ...input, operation: "commentOnPullRequest" }).pipe(
        Effect.flatMap((subjectId) =>
          client
            .AddComment({ subjectId, body: input.body })
            .pipe(graphql({ ...input, operation: "commentOnPullRequest" })),
        ),
        Effect.asVoid,
      );
    }),
    submitReview: Effect.fn("GitHubPullRequestApi.submitReview")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "submitReview");
      return yield* api
        .rest({
          host: input.host,
          operation: "submitReview",
          method: "POST",
          path: `${apiPath}/pulls/${input.number}/reviews`,
          body: buildReviewSubmission({
            verdict: input.verdict,
            body: input.body,
            comments: input.comments,
            expectedHeadSha: input.expectedHeadSha,
          }),
        })
        .pipe(Effect.asVoid);
    }),

    requireReviewThread: Effect.fn("GitHubPullRequestApi.requireReviewThread")(function (input) {
      return requireThreadOfPullRequest({ ...input, operation: "requireReviewThread" });
    }),

    replyToReviewThread: Effect.fn("GitHubPullRequestApi.replyToReviewThread")(function (input) {
      return client
        .AddReviewThreadReply({ threadId: input.threadId, body: input.body })
        .pipe(graphql({ ...input, operation: "replyToReviewThread" }), Effect.asVoid);
    }),

    setReviewThreadResolution: Effect.fn("GitHubPullRequestApi.setReviewThreadResolution")(
      function (input) {
        return (
          input.resolved
            ? client.ResolveReviewThread({ threadId: input.threadId }).pipe(Effect.asVoid)
            : client.UnresolveReviewThread({ threadId: input.threadId }).pipe(Effect.asVoid)
        ).pipe(graphql({ ...input, operation: "setReviewThreadResolution" }));
      },
    ),

    updatePullRequest: Effect.fn("GitHubPullRequestApi.updatePullRequest")(function* (input) {
      const { apiPath } = yield* requireValidatedGitHubRepository(input, "updatePullRequest");
      return yield* api
        .rest({
          host: input.host,
          operation: "updatePullRequest",
          method: "PATCH",
          path: `${apiPath}/pulls/${input.number}`,
          body: {
            ...(input.maintainerCanModify === undefined
              ? {}
              : { maintainer_can_modify: input.maintainerCanModify }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          },
          discardSuccessBody: true,
        })
        .pipe(Effect.asVoid);
    }),
  } satisfies Partial<GitHubPullRequestApi["Service"]>;
}

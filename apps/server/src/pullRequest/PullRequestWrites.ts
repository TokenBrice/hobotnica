import * as Effect from "effect/Effect";
import {
  PullRequestOperationError,
  type PullRequestAction,
  type PullRequestActionInput,
  type PullRequestRef,
  type PullRequestReviewVerdict,
  PullRequestSummary,
} from "@hobotnica/contracts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";

import * as ServerSettings from "../serverSettings.ts";
import type {
  ProviderChangeRequestDetail,
  ProviderChangeRequestSummary,
} from "@hobotnica/source-control-core/server/PullRequestProvider";
import { observeRead } from "./PullRequestCache.ts";
import type {
  PullRequestError,
  PullRequestService,
  PullRequestThreadOutcome,
} from "./PullRequestService.ts";
import type { ProjectResolver, SupportedProject } from "./PullRequestProjectResolver.ts";
import type { ToPullRequestError } from "./PullRequestErrors.ts";

const VERDICT_LABELS: Record<PullRequestReviewVerdict, string> = {
  comment: "review",
  approve: "approve",
  "request-changes": "request changes on",
};

const ACTION_ACCESS_REFUSALS: Record<PullRequestAction, string> = {
  merge: "You need write access on this repository to merge.",
  ready:
    "You need write access on this repository, or to have opened this change request, to mark it ready for review.",
  draft:
    "You need write access on this repository, or to have opened this change request, to return it to a draft.",
  close:
    "You need write access on this repository, or to have opened this change request, to close it.",
  "update-branch":
    "You need write access on this repository, or to have opened this change request, to update its branch.",
  reopen:
    "You need write access on this repository, or to have opened this change request, to reopen it.",
  "enable-auto-merge":
    "Auto-merge needs write access on this repository, and the repository has to allow it.",
  "disable-auto-merge":
    "You need write access on this repository to stop it being merged for you once it is ready.",
  revert: "You need write access on this repository to open a revert pull request.",
  "delete-branch": "You need write access on the source repository to delete its branch.",
  "approve-workflows":
    "You need write access on this repository to approve workflows from a fork pull request.",
};

const REVIEWER_REQUEST_REFUSAL = "You need write access on this repository to ask for a review.";
const LABEL_CHANGE_REFUSAL = "You need triage access on this repository to change its labels.";

/** Whether `expected` names `head`: the full SHA, or a hex prefix of at least 7 characters. */
export const isHeadSha = (head: string, expected: string) => {
  const wanted = expected.toLowerCase();
  return /^[0-9a-f]{7,}$/.test(wanted) ? head.toLowerCase().startsWith(wanted) : head === expected;
};

export const makePullRequestWrites = Effect.fn("PullRequestService.makeWrites")(function* (
  deps: Pick<ProjectResolver, "requireProject"> & {
    readonly toPullRequestError: ToPullRequestError;
    readonly refreshAfterTurn: PullRequestService["Service"]["refreshAfterTurn"];
    readonly toSummary: (
      project: SupportedProject,
      changeRequest: ProviderChangeRequestSummary | ProviderChangeRequestDetail,
      observedAt: number,
      reply?: boolean,
    ) => PullRequestSummary;
  },
) {
  const { requireProject, toPullRequestError, toSummary, refreshAfterTurn } = deps;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  // Access can change after page load; recheck every write.
  const viewerPermissionsOf = (
    project: SupportedProject,
    ref: PullRequestRef,
    operation: string,
    includeUpdateBranch = false,
  ) =>
    project.api
      .getViewerPermissions({
        cwd: project.project.workspaceRoot,
        repository: project.repository,
        host: project.host,
        number: ref.number,
        includeUpdateBranch,
      })
      .pipe(Effect.mapError(toPullRequestError(operation)));

  type ActionOutcome = {
    readonly repository: string;
    readonly summary: PullRequestSummary | undefined;
  };
  const runAction = (
    input: PullRequestActionInput,
  ): Effect.Effect<ActionOutcome, PullRequestError> =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<ActionOutcome, PullRequestError> => {
        if (input.action === "delete-branch" && project.api.capabilities.deleteBranch !== true) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: "This host cannot delete a change request's source branch.",
            }),
          );
        }
        const stackAutoMerge =
          input.action === "enable-auto-merge" || input.action === "disable-auto-merge";
        if (
          input.stackNumber !== undefined &&
          (project.api.capabilities.stackActions !== true ||
            !(
              ["merge", "update-branch"].includes(input.action) ||
              (stackAutoMerge && project.api.capabilities.stackAutoMerge === true)
            ) ||
            (input.expectedStackHeads === undefined && input.action !== "disable-auto-merge") ||
            (input.action === "update-branch" && input.updateMethod !== "rebase"))
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: "This stack action is not supported or has no expected head revision.",
            }),
          );
        }
        if (!project.api.capabilities.actions.includes(input.action)) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot ${input.action} a change request.`,
            }),
          );
        }
        // Refuse unsupported strategies; providers silently map unrecognized methods to their default.
        if (
          input.mergeMethod !== undefined &&
          !project.api.capabilities.mergeMethods.includes(input.mergeMethod)
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot merge with the ${input.mergeMethod} strategy.`,
            }),
          );
        }
        if (
          input.updateMethod !== undefined &&
          !(project.api.capabilities.updateMethods ?? []).includes(input.updateMethod)
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "runAction",
              detail: `This host cannot update a branch by ${input.updateMethod}.`,
            }),
          );
        }
        const operation = viewerPermissionsOf(
          project,
          input,
          "runAction",
          input.action === "update-branch",
        ).pipe(
          Effect.flatMap((viewer): Effect.Effect<ActionOutcome, PullRequestError> => {
            const stackRebase = input.stackNumber !== undefined && input.action === "update-branch";
            if (
              stackRebase ? viewer.stackRebase !== true : !viewer.actions.includes(input.action)
            ) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "runAction",
                  detail: ACTION_ACCESS_REFUSALS[input.action],
                }),
              );
            }
            if (
              !stackRebase &&
              input.updateMethod !== undefined &&
              !(viewer.updateMethods ?? []).includes(input.updateMethod)
            ) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "runAction",
                  detail: ACTION_ACCESS_REFUSALS["update-branch"],
                }),
              );
            }
            const mergeSettings =
              project.api.mergeMessageRewrite !== undefined &&
              input.stackNumber === undefined &&
              (input.action === "merge" || input.action === "enable-auto-merge")
                ? serverSettings.getSettings.pipe(
                    Effect.map(
                      (settings) =>
                        resolveProjectSettings(settings, project.project.id).settings
                          .removeAgentCreditsOnMerge,
                    ),
                    Effect.mapError(
                      () =>
                        new PullRequestOperationError({
                          operation: "runAction",
                          detail: "Could not read merge settings.",
                        }),
                    ),
                  )
                : Effect.succeed(false);
            return Effect.zipWith(
              pinnedHead(project, input, "runAction", viewer.headSha),
              mergeSettings,
              (expectedHeadSha, removeAgentCreditsOnMerge) => ({
                expectedHeadSha,
                removeAgentCreditsOnMerge,
              }),
            ).pipe(
              Effect.flatMap(({ expectedHeadSha, removeAgentCreditsOnMerge }) =>
                project.api
                  .runAction({
                    cwd: project.project.workspaceRoot,
                    repository: project.repository,
                    host: project.host,
                    number: input.number,
                    action: input.action,
                    ...(removeAgentCreditsOnMerge ? { removeAgentCreditsOnMerge: true } : {}),
                    ...(input.stackNumber === undefined ? {} : { stackNumber: input.stackNumber }),
                    ...(input.expectedStackHeads === undefined
                      ? {}
                      : { expectedStackHeads: input.expectedStackHeads }),
                    ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
                    ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
                    ...(input.updateMethod === undefined
                      ? {}
                      : { updateMethod: input.updateMethod }),
                  })
                  .pipe(
                    Effect.ensuring(
                      input.stackNumber === undefined
                        ? Effect.void
                        : refreshAfterTurn(project.project.id),
                    ),
                    Effect.mapError(toPullRequestError("runAction")),
                    observeRead,
                    Effect.map(({ value, observedAt }) => ({
                      repository:
                        project.repositoryKey !== null
                          ? input.repository.trim()
                          : project.repository,
                      summary:
                        value === undefined || input.stackNumber !== undefined
                          ? undefined
                          : toSummary(project, value, observedAt, true),
                    })),
                  ),
              ),
            );
          }),
        );
        return input.action === "delete-branch" && project.api.withVerifiedCredential !== undefined
          ? project.api
              .withVerifiedCredential(
                {
                  cwd: project.project.workspaceRoot,
                  host: project.host,
                  repository: project.repository,
                },
                () => operation.pipe(Effect.result),
              )
              .pipe(
                Effect.mapError(toPullRequestError("runAction")),
                Effect.flatMap(Effect.fromResult),
              )
          : operation;
      }),
    );

  // Hosts that cannot pin a write to a commit still refuse a head that already moved.
  // Shares the span of the write.
  const pinnedHead = Effect.fnUntraced(function* (
    project: SupportedProject,
    input: { readonly number: number; readonly expectedHeadSha?: string | undefined },
    operation: string,
    /** The head in the permission read just before this, from a host that answers with it. */
    seenHead: string | null | undefined,
  ) {
    const expected = input.expectedHeadSha;
    if (expected === undefined) return undefined;
    const head =
      typeof seenHead === "string"
        ? seenHead
        : (yield* project.api
            .getChangeRequest({
              cwd: project.project.workspaceRoot,
              repository: project.repository,
              host: project.host,
              number: input.number,
            })
            .pipe(Effect.mapError(toPullRequestError(operation)))).headSha;
    if (typeof head === "string" && isHeadSha(head, expected)) return head;
    return yield* new PullRequestOperationError({
      operation,
      detail: `The head is now ${head ?? "unknown"}, not ${expected}. Review the new commits first.`,
    });
  });

  const comment: PullRequestService["Service"]["comment"] = (input) =>
    (input.body.trim().length === 0
      ? Effect.fail(
          new PullRequestOperationError({
            operation: "comment",
            detail: "A comment cannot be empty.",
          }),
        )
      : requireProject(input)
    ).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        if (!project.api.capabilities.comment) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "comment",
              detail: "This host cannot post a comment on a change request.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "comment").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> => {
            if (!viewer.comment) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "comment",
                  detail:
                    "You need write access on this repository to comment on a change request.",
                }),
              );
            }
            return project.api
              .comment({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
                body: input.body,
              })
              .pipe(Effect.mapError(toPullRequestError("comment")));
          }),
        );
      }),
    );

  // Hosts let authors edit without reporting that permission; checking it would wrongly deny access.
  const update: PullRequestService["Service"]["update"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const rewrite = project.api.updateChangeRequest;
        if (project.api.capabilities.edit?.changeRequest !== true || rewrite === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "This host cannot rewrite a change request.",
            }),
          );
        }
        if (
          input.maintainerCanModify !== undefined &&
          project.api.capabilities.edit?.maintainerEdits !== true
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "This host does not support maintainer edits.",
            }),
          );
        }
        if (
          input.title === undefined &&
          input.body === undefined &&
          input.maintainerCanModify === undefined
        ) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "update",
              detail: "Nothing was changed.",
            }),
          );
        }
        return rewrite({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          ...(input.maintainerCanModify === undefined
            ? {}
            : { maintainerCanModify: input.maintainerCanModify }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        }).pipe(Effect.mapError(toPullRequestError("update")));
      }),
    );

  const submitReview: PullRequestService["Service"]["submitReview"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const review = project.api.capabilities.review;
        const refuse = (detail: string) =>
          Effect.fail(new PullRequestOperationError({ operation: "submitReview", detail }));
        if (!review.verdicts.includes(input.verdict)) {
          return refuse(`This host cannot ${VERDICT_LABELS[input.verdict]} a change request.`);
        }
        if (input.comments.length > 0 && !review.inlineComment) {
          return refuse("This host cannot comment on a line of a change request.");
        }
        if (
          input.verdict !== "approve" &&
          input.body.trim().length === 0 &&
          input.comments.length === 0
        ) {
          return refuse("A review needs a summary or at least one comment.");
        }
        return viewerPermissionsOf(project, input, "submitReview").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> => {
            if (!viewer.verdicts.includes(input.verdict)) {
              return refuse(
                `You need write access on this repository to ${
                  VERDICT_LABELS[input.verdict]
                } a change request.`,
              );
            }
            if (input.comments.length > 0 && !viewer.comment) {
              return refuse(
                "You need write access on this repository to comment on a line of a change request.",
              );
            }
            return pinnedHead(project, input, "submitReview", viewer.headSha).pipe(
              Effect.flatMap((expectedHeadSha) =>
                project.api
                  .submitReview({
                    cwd: project.project.workspaceRoot,
                    repository: project.repository,
                    host: project.host,
                    number: input.number,
                    verdict: input.verdict,
                    body: input.body,
                    comments: input.comments,
                    ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
                  })
                  .pipe(Effect.mapError(toPullRequestError("submitReview"))),
              ),
            );
          }),
        );
      }),
    );

  const respondToThreads: PullRequestService["Service"]["respondToThreads"] = Effect.fn(
    "PullRequestService.respondToThreads",
  )(function* (input) {
    const replies = input.responses.some((response) => response.body !== undefined);
    const resolutions = input.responses.some((response) => response.resolved !== undefined);
    const fail = (operation: string, detail: string) =>
      Effect.fail(new PullRequestOperationError({ operation, detail }));
    if (input.responses.some((response) => response.body?.trim().length === 0)) {
      return yield* fail("replyToThread", "A reply cannot be empty.");
    }
    const project = yield* requireProject(input);
    const { review } = project.api.capabilities;
    if (replies && !review.reply) {
      return yield* fail("replyToThread", "This host cannot reply to a review conversation.");
    }
    if (resolutions && !review.resolve) {
      return yield* fail("setThreadResolution", "This host cannot resolve a review conversation.");
    }
    const viewer = yield* viewerPermissionsOf(
      project,
      input,
      replies ? "replyToThread" : "setThreadResolution",
    );
    if (replies && !viewer.comment) {
      return yield* fail(
        "replyToThread",
        "You need write access on this repository to reply to a review conversation.",
      );
    }
    if (resolutions && !viewer.resolve) {
      return yield* fail(
        "setThreadResolution",
        "You need write access on this repository, or to have opened this change request, to resolve a review conversation.",
      );
    }
    return yield* Effect.forEach(input.responses, (response) =>
      project.api
        .respondToThread({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          threadId: response.threadId,
          body: response.body,
          resolved: response.resolved,
        })
        .pipe(
          Effect.match({
            onSuccess: (): PullRequestThreadOutcome => ({
              threadId: response.threadId,
              replied: response.body !== undefined,
              resolved: response.resolved ?? null,
            }),
            onFailure: (error): PullRequestThreadOutcome => ({
              threadId: response.threadId,
              // The provider names the step that failed; a failed resolution follows the reply.
              replied: response.body !== undefined && error.operation === "setThreadResolution",
              resolved: null,
              error: toPullRequestError(error.operation)(error),
            }),
          }),
        ),
    );
  });

  const requestReviewers: PullRequestService["Service"]["requestReviewers"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        if (!project.api.capabilities.reviewers.request) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "requestReviewers",
              detail: "This host cannot ask somebody for a review.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "requestReviewers").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> => {
            if (!viewer.requestReviewers) {
              return Effect.fail(
                new PullRequestOperationError({
                  operation: "requestReviewers",
                  detail: REVIEWER_REQUEST_REFUSAL,
                }),
              );
            }
            return project.api
              .setReviewerRequest({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
                reviewers: input.reviewers,
                requested: input.requested,
              })
              .pipe(Effect.mapError(toPullRequestError("requestReviewers")));
          }),
        );
      }),
    );

  const setLabels: PullRequestService["Service"]["setLabels"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project): Effect.Effect<void, PullRequestError> => {
        const change = project.api.setLabels;
        if (project.api.capabilities.labels !== true || change === undefined) {
          return Effect.fail(
            new PullRequestOperationError({
              operation: "setLabels",
              detail: "This host cannot change the labels on a change request.",
            }),
          );
        }
        return viewerPermissionsOf(project, input, "setLabels").pipe(
          Effect.flatMap((viewer): Effect.Effect<void, PullRequestError> =>
            viewer.labels === false
              ? Effect.fail(
                  new PullRequestOperationError({
                    operation: "setLabels",
                    detail: LABEL_CHANGE_REFUSAL,
                  }),
                )
              : change({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                  labels: input.labels,
                  applied: input.applied,
                }).pipe(Effect.mapError(toPullRequestError("setLabels"))),
          ),
        );
      }),
    );

  return {
    runAction,
    comment,
    update,
    submitReview,
    respondToThreads,
    requestReviewers,
    setLabels,
  };
});

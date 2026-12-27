import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  PullRequestOperationError,
  PullRequestUnavailableError,
  type OrchestrationProjectShell,
  type ProjectId,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestCommentInput,
  type PullRequestDetail,
  type PullRequestChecks,
  type PullRequestDiffInput,
  type PullRequestDiffResult,
  type PullRequestInvalidateInput,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestRef,
  type PullRequestReviewerRequestInput,
  type PullRequestLabelChangeInput,
  type PullRequestSubmitReviewInput,
  PullRequestStack,
  PullRequestSummary,
  type PullRequestThreadResponsesInput,
  type PullRequestThreadCommentsInput,
  type PullRequestThreadCommentsResult,
  type PullRequestUpdateInput,
  type ThreadPullRequestKey,
} from "@hobotnica/contracts";

import {
  type ProviderChangeRequestDetail,
  type ProviderCheckLog,
  type ProviderCheckRerun,
  type ProviderChangeRequestSummary,
  type ProviderChangeRequestWatchFingerprint,
  PullRequestProviderError,
} from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import { makePullRequestChecks } from "./PullRequestChecks.ts";
import { type UnavailableRequirementOf, toPullRequestErrorWith } from "./PullRequestErrors.ts";
import { makePullRequestListing } from "./PullRequestListing.ts";
import { makePullRequestWrites } from "./PullRequestWrites.ts";
import { credentialNamespace, makePullRequestCache, observeRead } from "./PullRequestCache.ts";
import { makeProjectResolver, type SupportedProject } from "./PullRequestProjectResolver.ts";

export interface PullRequestMergeEvent extends PullRequestRef {
  readonly mergedAt: string;
}

export type PullRequestError = PullRequestUnavailableError | PullRequestOperationError;

export interface PullRequestDiffRevision {
  readonly headSha: string;
  readonly baseSha: string;
}

export interface PullRequestThreadOutcome {
  readonly threadId: string;
  readonly replied: boolean;
  /** The state the thread was set to, or null when unchanged. */
  readonly resolved: boolean | null;
  readonly error?: PullRequestError;
}

const routingCredential = Context.Reference<{
  readonly credentialFingerprint: string;
  readonly viewer: string;
} | null>("t3/PullRequestService/routingCredential", { defaultValue: () => null });

export class PullRequestService extends Context.Service<
  PullRequestService,
  {
    readonly list: (
      input: PullRequestListInput & {
        /** Agent lists omit row details such as mergeability, labels, stats and stack badges. */
        readonly brief?: boolean;
      },
    ) => Effect.Effect<PullRequestListResult, PullRequestError>;
    readonly withRoutingCredential: <A, E, R>(
      input: PullRequestRef,
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PullRequestError, R>;
    readonly summary: (
      input: PullRequestRef,
      options?: {
        readonly recoverTransientFailure?: boolean;
        /** Registration preflights must reach the provider despite a successful cached read. */
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestSummary, PullRequestError>;
    /** Whether the reference's host batches summary reads; false when it cannot be resolved. */
    readonly batchesReads: (input: PullRequestRef) => Effect.Effect<boolean>;
    readonly stack: (
      input: PullRequestRef,
      options?: {
        readonly includeDetails?: boolean;
        /** A merge pins these heads, so it must not read them from the cache. */
        readonly bypassCache?: boolean;
      },
    ) => Effect.Effect<PullRequestStack | null, PullRequestError>;
    readonly subscribeMerges: Effect.Effect<
      Stream.Stream<PullRequestMergeEvent>,
      never,
      Scope.Scope
    >;
    readonly subscribeStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
    readonly subscribeRefreshes: Stream.Stream<number>;
    readonly subscribeLinkedThreadRefreshes: Stream.Stream<number>;
    /** Wakes linked-thread readers only; other pull request reads don't depend on thread links. */
    readonly notifyLinkedThreadsChanged: Effect.Effect<void>;
    readonly refreshAfterTurn: (
      projectId: ProjectId,
      options?: { readonly pushed?: boolean },
    ) => Effect.Effect<void>;
    /** Project and remote lookups inside `effect` read once per filter, e.g. across one sync sweep. */
    readonly withSharedProjectReads: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly detail: (
      input: PullRequestRef,
      options?: { readonly bypassCache?: boolean },
    ) => Effect.Effect<PullRequestDetail, PullRequestError>;
    readonly checks: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestChecks | null, PullRequestError>;
    readonly watchFingerprint: (
      input: PullRequestRef,
    ) => Effect.Effect<ProviderChangeRequestWatchFingerprint | null, PullRequestError>;
    readonly activity: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestActivity, PullRequestError>;
    /** Emits when the host reports a change; empty where the host has no event feed. */
    readonly changes: (input: PullRequestRef) => Stream.Stream<void>;
    /** Whether the project's checkout is on a forge T3 reads change requests from. */
    readonly servesProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** The project as `servesProject` sees it: identity resolved, its forge refined. */
    readonly addressedProject: (
      projectId: ProjectId,
    ) => Effect.Effect<OrchestrationProjectShell | undefined, PullRequestError>;
    readonly threadComments: (
      input: PullRequestThreadCommentsInput,
    ) => Effect.Effect<PullRequestThreadCommentsResult, PullRequestError>;
    /**
     * With `revision`, the raw diff of that head and base, shared across reads until it ages out;
     * without it, a fresh read of the change request's current diff.
     */
    readonly diff: (
      input: PullRequestDiffInput & { readonly revision?: PullRequestDiffRevision },
    ) => Effect.Effect<PullRequestDiffResult, PullRequestError>;
    readonly runAction: (
      input: PullRequestActionInput,
    ) => Effect.Effect<PullRequestSummary | undefined, PullRequestError>;
    /** Tails of the failing checks' logs, or logs for checks matching a name. */
    readonly checkLogs: (
      input: PullRequestRef & {
        readonly check?: string;
        /** Default 80 when only failed steps are kept, else 200. */
        readonly tailLines?: number;
        readonly filter?: string;
        readonly failedStepOnly?: boolean;
      },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckLog>, PullRequestError>;
    /** Re-runs the failing checks, or only the named check. */
    readonly rerunChecks: (
      input: PullRequestRef & { readonly check?: string },
    ) => Effect.Effect<ReadonlyArray<ProviderCheckRerun>, PullRequestError>;
    readonly update: (input: PullRequestUpdateInput) => Effect.Effect<void, PullRequestError>;
    readonly comment: (input: PullRequestCommentInput) => Effect.Effect<void, PullRequestError>;
    readonly submitReview: (
      input: PullRequestSubmitReviewInput,
    ) => Effect.Effect<void, PullRequestError>;
    /**
     * Answers review threads in order behind one permission read. A thread that fails does not
     * stop the rest; its outcome says whether its reply went out before the failure.
     */
    readonly respondToThreads: (
      input: PullRequestThreadResponsesInput,
    ) => Effect.Effect<ReadonlyArray<PullRequestThreadOutcome>, PullRequestError>;
    readonly requestReviewers: (
      input: PullRequestReviewerRequestInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly setLabels: (
      input: PullRequestLabelChangeInput,
    ) => Effect.Effect<void, PullRequestError>;
    readonly invalidate: (
      input: PullRequestInvalidateInput,
      options?: { readonly notifyReaders?: boolean },
    ) => Effect.Effect<void>;
  }
>()("hobotnica/pullRequest/PullRequestService") {}

export const make = Effect.gen(function* () {
  const mergedPullRequests = yield* PubSub.sliding<PullRequestMergeEvent>(64);
  const stateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
  const pullRequestRefreshes = yield* SubscriptionRef.make(0);
  const linkedThreadRefreshes = yield* SubscriptionRef.make(0);
  const registry = yield* PullRequestProviderRegistry.PullRequestProviderRegistry;
  const requirementOf: UnavailableRequirementOf = (kind) =>
    registry.get(kind)?.unavailableRequirement;
  const toPullRequestError = toPullRequestErrorWith(requirementOf);
  const readCache = yield* PullRequestReadCache.PullRequestReadCache;

  const {
    listWorkspaceProjects,
    withSharedProjectReads,
    requireProject,
    canonicalRef,
    resolveViewers,
    forgetViewers,
  } = yield* makeProjectResolver;

  // A failed read keeps the tools: their calls report the failure.
  const servesProject: PullRequestService["Service"]["servesProject"] = (projectId) =>
    listWorkspaceProjects({ projectId }).pipe(
      Effect.map(({ supported }) => supported.length > 0),
      Effect.orElseSucceed(() => true),
    );

  const addressedProject: PullRequestService["Service"]["addressedProject"] = (projectId) =>
    listWorkspaceProjects({ projectId }).pipe(
      Effect.map(({ projects, supported }) => {
        const own = supported[0];
        if (own === undefined) return projects.find((project) => project.id === projectId);
        const identity = own.project.repositoryIdentity;
        return identity == null || identity.provider === own.kind
          ? own.project
          : { ...own.project, repositoryIdentity: { ...identity, provider: own.kind } };
      }),
    );

  const changes: PullRequestService["Service"]["changes"] = (input) =>
    Stream.unwrap(
      requireProject(input).pipe(
        Effect.map((project) =>
          project.api.changeRequestEvents === undefined
            ? Stream.empty
            : project.api.changeRequestEvents({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
              }),
        ),
        Effect.orElseSucceed(() => Stream.empty),
      ),
    );

  const listUncached = makePullRequestListing({
    listWorkspaceProjects,
    resolveViewers,
    toPullRequestError,
    requirementOf,
  });

  const viewerOf = (project: SupportedProject): Effect.Effect<string | null> =>
    routingCredential.pipe(
      Effect.flatMap((credential) =>
        credential !== null
          ? Effect.succeed(credential.viewer)
          : resolveViewers([project], new Map()).pipe(
              Effect.map(([resolved]) => resolved?.viewer ?? null),
            ),
      ),
    );

  const withRoutingCredential: PullRequestService["Service"]["withRoutingCredential"] = Effect.fn(
    "PullRequestService.withRoutingCredential",
  )(function* (input, operation) {
    if (input.expectedAccountId === undefined) return yield* operation;
    const rejected = () =>
      new PullRequestOperationError({
        operation: "routeIdentity",
        detail: "The signed-in account could not be verified before starting the operation.",
      });
    const project = yield* requireProject(input).pipe(Effect.mapError(rejected));
    const api = registry.get(project.api.kind);
    if (
      api?.withVerifiedCredential === undefined ||
      input.host?.toLowerCase() !== project.host.toLowerCase()
    ) {
      return yield* rejected();
    }
    const result = yield* api
      .withVerifiedCredential(
        { cwd: project.project.workspaceRoot, host: project.host, repository: project.repository },
        (identity) =>
          identity.accountId === input.expectedAccountId
            ? operation.pipe(Effect.provideService(routingCredential, identity), Effect.result)
            : Effect.fail(rejected()),
      )
      .pipe(Effect.catchTags({ PullRequestProviderError: () => Effect.fail(rejected()) }));
    return yield* Effect.fromResult(result);
  });

  const toSummary = (
    project: SupportedProject,
    changeRequest: ProviderChangeRequestSummary | ProviderChangeRequestDetail,
    observedAt: number,
    reply = false,
  ): PullRequestSummary => ({
    provider: project.api.kind,
    projectId: project.project.id,
    repository: project.repository,
    number: changeRequest.number,
    title: changeRequest.title,
    url: changeRequest.url,
    state: changeRequest.state,
    headBranch: changeRequest.headBranch,
    baseBranch: changeRequest.baseBranch,
    ...(changeRequest.baseSha ? { baseSha: changeRequest.baseSha } : {}),
    // An action reply may not carry these, and null would erase a time a client already holds.
    ...(changeRequest.closedAt === undefined && reply
      ? {}
      : { closedAt: changeRequest.closedAt ?? null }),
    ...(changeRequest.mergedAt === undefined && reply
      ? {}
      : { mergedAt: changeRequest.mergedAt ?? null }),
    updatedAt: changeRequest.updatedAt,
    observedAt,
    ...(changeRequest.isDraft === undefined ? {} : { isDraft: changeRequest.isDraft }),
    ...(changeRequest.author === undefined ? {} : { author: changeRequest.author }),
    ...(changeRequest.additions === undefined ? {} : { additions: changeRequest.additions }),
    ...(changeRequest.deletions === undefined ? {} : { deletions: changeRequest.deletions }),
    ...(changeRequest.changedFiles === undefined
      ? {}
      : { changedFiles: changeRequest.changedFiles }),
    ...(changeRequest.reviewDecision === undefined
      ? {}
      : { reviewDecision: changeRequest.reviewDecision }),
    ...(changeRequest.checksState === undefined ? {} : { checksState: changeRequest.checksState }),
    ...(changeRequest.mergeability === undefined
      ? {}
      : { mergeability: changeRequest.mergeability }),
    ...(changeRequest.rebaseRequired === undefined
      ? {}
      : { rebaseRequired: changeRequest.rebaseRequired }),
    ...(changeRequest.stack === undefined ? {} : { stack: changeRequest.stack }),
    ...(changeRequest.headSha?.trim() ? { headSha: changeRequest.headSha.trim() } : {}),
    ...(changeRequest.autoMergeEnabled === undefined
      ? {}
      : { autoMergeEnabled: changeRequest.autoMergeEnabled }),
    ...(changeRequest.autoMergeMethod === undefined
      ? {}
      : { autoMergeMethod: changeRequest.autoMergeMethod }),
  });

  const summaryUncached: PullRequestService["Service"]["summary"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const providerInput = {
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
        };
        const read: Effect.Effect<
          ProviderChangeRequestSummary | ProviderChangeRequestDetail,
          PullRequestProviderError
        > =
          project.api.getChangeRequestSummary === undefined
            ? project.api.getChangeRequest(providerInput)
            : project.api.getChangeRequestSummary(providerInput);
        return read.pipe(
          Effect.mapError(toPullRequestError("summary")),
          observeRead,
          Effect.map(({ value, observedAt }) => toSummary(project, value, observedAt)),
        );
      }),
    );

  const stackUncached: PullRequestService["Service"]["stack"] = (input, options) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getChangeRequestStack;
        if (read === undefined) return Effect.succeed(null);
        return read({
          cwd: project.project.workspaceRoot,
          repository: project.repository,
          host: project.host,
          number: input.number,
          includeDetails: options?.includeDetails !== false,
        }).pipe(
          Effect.mapError(toPullRequestError("stack")),
          Effect.map((stack): PullRequestStack | null =>
            stack === null
              ? null
              : {
                  id: stack.id,
                  number: stack.number,
                  url: stack.url,
                  base: stack.base,
                  layers: stack.layers.map((layer) => ({
                    ...layer,
                    number: layer.number,
                    headBranch: layer.headBranch,
                    state: layer.state,
                  })),
                },
          ),
        );
      }),
    );

  const detailUncached: PullRequestService["Service"]["detail"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        Effect.all(
          [
            project.api
              .getChangeRequest({
                cwd: project.project.workspaceRoot,
                repository: project.repository,
                host: project.host,
                number: input.number,
              })
              .pipe(Effect.mapError(toPullRequestError("detail")), observeRead),
            viewerOf(project),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([{ value: changeRequest, observedAt }, viewer]): PullRequestDetail => ({
            provider: project.api.kind,
            capabilities: project.api.capabilities,
            projectId: project.project.id,
            projectTitle: project.project.title,
            workspaceRoot: project.project.workspaceRoot,
            repository: project.repository,
            number: changeRequest.number,
            title: changeRequest.title,
            body: changeRequest.body,
            url: changeRequest.url,
            author: changeRequest.author,
            state: changeRequest.state,
            isDraft: changeRequest.isDraft,
            mergeability: changeRequest.mergeability,
            ...(changeRequest.rebaseRequired === undefined
              ? {}
              : { rebaseRequired: changeRequest.rebaseRequired }),
            additions: changeRequest.additions,
            deletions: changeRequest.deletions,
            changedFiles: changeRequest.changedFiles,
            headBranch: changeRequest.headBranch,
            ...(changeRequest.headRepositoryNameWithOwner === undefined
              ? {}
              : { headRepositoryNameWithOwner: changeRequest.headRepositoryNameWithOwner }),
            ...(changeRequest.headSha ? { headSha: changeRequest.headSha } : {}),
            baseBranch: changeRequest.baseBranch,
            ...(changeRequest.baseSha ? { baseSha: changeRequest.baseSha } : {}),
            createdAt: changeRequest.createdAt,
            updatedAt: changeRequest.updatedAt,
            observedAt,
            mergedAt: changeRequest.mergedAt,
            ...(changeRequest.mergeCommitSha
              ? { mergeCommitSha: changeRequest.mergeCommitSha }
              : {}),
            ...(changeRequest.mergedBy ? { mergedBy: changeRequest.mergedBy } : {}),
            closedAt: changeRequest.closedAt,
            ...(changeRequest.reviewDecision == null
              ? {}
              : { reviewDecision: changeRequest.reviewDecision }),
            reviewers: changeRequest.reviewers,
            labels: changeRequest.labels,
            checks: changeRequest.checks,
            mergeCapabilities: changeRequest.mergeCapabilities,
            viewerPermissions: changeRequest.viewerPermissions,
            ...(viewer === null || viewer.trim().length === 0 ? {} : { viewer }),
            ...(changeRequest.baseComparison === undefined
              ? {}
              : { baseComparison: changeRequest.baseComparison }),
            ...(changeRequest.behindBy === undefined ? {} : { behindBy: changeRequest.behindBy }),
            ...(changeRequest.autoMergeEnabled === undefined
              ? {}
              : { autoMergeEnabled: changeRequest.autoMergeEnabled }),
            ...(changeRequest.autoMergeMethod === undefined
              ? {}
              : { autoMergeMethod: changeRequest.autoMergeMethod }),
            ...(changeRequest.maintainerCanModify === undefined
              ? {}
              : { maintainerCanModify: changeRequest.maintainerCanModify }),
            ...(changeRequest.workflowApprovalsRequired === undefined
              ? {}
              : { workflowApprovalsRequired: changeRequest.workflowApprovalsRequired }),
            ...(changeRequest.mergeQueueRemoval === undefined
              ? {}
              : { mergeQueueRemoval: changeRequest.mergeQueueRemoval }),
            ...(changeRequest.visibility === undefined
              ? {}
              : { visibility: changeRequest.visibility }),
            ...(changeRequest.checksInProgress === undefined
              ? {}
              : { checksInProgress: changeRequest.checksInProgress }),
            ...(changeRequest.checksTruncated === undefined
              ? {}
              : { checksTruncated: changeRequest.checksTruncated }),
            ...(changeRequest.supersededGateIds === undefined
              ? {}
              : { supersededGateIds: changeRequest.supersededGateIds }),
          })),
        ),
      ),
    );

  const activityUncached: PullRequestService["Service"]["activity"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api
          .getChangeRequestActivity({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: input.number,
          })
          .pipe(
            Effect.mapError(toPullRequestError("activity")),
            Effect.map((activity): PullRequestActivity => ({
              ...(activity.author === undefined ? {} : { author: activity.author }),
              ...(activity.reviewers === undefined ? {} : { reviewers: activity.reviewers }),
              comments: activity.comments,
              commentCount: activity.commentCount,
              commentsTruncated: activity.commentsTruncated,
              ...(activity.reviewThreadsTruncated === undefined
                ? {}
                : { reviewThreadsTruncated: activity.reviewThreadsTruncated }),
              ...(activity.reviewThreadsUnavailable === undefined
                ? {}
                : { reviewThreadsUnavailable: activity.reviewThreadsUnavailable }),
              reviewThreads: activity.reviewThreads,
              ...(activity.overviewThreads === undefined
                ? {}
                : { overviewThreads: activity.overviewThreads }),
            })),
          ),
      ),
    );

  const threadComments: PullRequestService["Service"]["threadComments"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap(
        (project): Effect.Effect<PullRequestThreadCommentsResult, PullRequestError> => {
          const read = project.api.getReviewThreadComments;
          if (read === undefined) {
            return Effect.fail(
              new PullRequestOperationError({
                operation: "threadComments",
                detail: "This host does not page review thread comments.",
              }),
            );
          }
          return read({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            number: input.number,
            threadId: input.threadId,
            cursor: input.cursor,
          }).pipe(Effect.mapError(toPullRequestError("threadComments")));
        },
      ),
    );

  /**
   * Raw reads keep long lines whole and say which source a slice came from, for paging by bytes;
   * pinned and unpinned reads alike, so a withheld file's patch is never cut or unlabeled.
   */
  const diffUncached = (
    input: PullRequestDiffInput,
  ): Effect.Effect<PullRequestDiffResult, PullRequestError> =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        input.path !== undefined && project.api.capabilities.withheldFileDiff !== true
          ? Effect.fail(
              new PullRequestOperationError({
                operation: "diff",
                detail: "This host cannot read one file of a change request's diff.",
              }),
            )
          : project.api.capabilities.diff
            ? project.api
                .getDiff({
                  cwd: project.project.workspaceRoot,
                  repository: project.repository,
                  host: project.host,
                  number: input.number,
                  ...(input.path === undefined ? {} : { path: input.path }),
                  raw: true,
                  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                })
                .pipe(Effect.mapError(toPullRequestError("diff")))
            : Effect.fail(
                new PullRequestOperationError({
                  operation: "diff",
                  detail: "This host cannot provide a diff for a change request.",
                }),
              ),
      ),
    );

  const {
    summary,
    stack,
    list,
    detail,
    activity,
    diff,
    checks,
    watchFingerprint,
    invalidate,
    refreshAfterTurn,
    invalidatedByMutation,
    refScope,
    publishMutation,
  } = yield* makePullRequestCache({
    requireProject,
    canonicalRef,
    toPullRequestError,
    listUncached,
    summaryUncached,
    stackUncached,
    detailUncached,
    activityUncached,
    diffUncached,
    forgetViewers,
    stateChanges,
    pullRequestRefreshes,
  });

  const batchesReads: PullRequestService["Service"]["batchesReads"] = Effect.fn(
    "PullRequestService.batchesReads",
  )(
    function* (input) {
      const project = yield* requireProject(input);
      return project.api.batchesReads === true;
    },
    Effect.orElseSucceed(() => false),
  );

  const notifyLinkedThreadsChanged = SubscriptionRef.update(
    linkedThreadRefreshes,
    (revision) => revision + 1,
  );

  const {
    runAction,
    comment,
    update,
    submitReview,
    respondToThreads,
    requestReviewers,
    setLabels,
  } = yield* makePullRequestWrites({
    requireProject,
    toPullRequestError,
    toSummary,
    refreshAfterTurn,
  });

  const { checkLogs, rerunChecks } = yield* makePullRequestChecks({
    requireProject,
    canonicalRef,
    refScope,
    publishMutation,
    toPullRequestError,
  });

  const runActionAndInvalidate: PullRequestService["Service"]["runAction"] = Effect.fn(
    "PullRequestService.runActionAndInvalidate",
  )(function* (input) {
    const ref = yield* canonicalRef(input);
    yield* readCache.invalidate(refScope(ref));
    // A refusal (e.g. a merge conflict) means readers hold stale state, so refresh them too.
    const { repository, summary } = yield* runAction(input).pipe(
      Effect.ensuring(readCache.invalidate(refScope(ref))),
      Effect.tapError(() => publishMutation(ref)),
    );
    yield* publishMutation({ ...ref, repository });
    let reply = summary;
    if (input.action === "merge" || input.action === "enable-auto-merge") {
      // A successful merge action can merely enqueue the PR or enable auto-merge.
      const merged = summary?.state === "merged" ? summary : null;
      const confirmed =
        merged?.mergedAt != null
          ? merged
          : yield* summaryUncached({ ...input, repository }).pipe(
              Effect.map((reread) => (reread.state === "merged" ? reread : merged)),
              Effect.catch((error) =>
                Effect.logWarning("failed to confirm pull request merge", { error }).pipe(
                  Effect.as(merged),
                ),
              ),
            );
      if (confirmed?.state === "merged") {
        reply = confirmed;
        yield* PubSub.publish(mergedPullRequests, {
          projectId: input.projectId,
          repository,
          number: input.number,
          mergedAt: confirmed.mergedAt ?? DateTime.formatIso(yield* DateTime.now),
        });
      }
    }
    return input.replyWithSummary === true ? reply : undefined;
  });

  const credentialCached =
    <I extends PullRequestRef, Args extends ReadonlyArray<unknown>, A, E>(
      read: (input: I, ...args: Args) => Effect.Effect<A, E>,
    ) =>
    (input: I, ...args: Args) =>
      Effect.gen(function* () {
        const ref = yield* canonicalRef(input);
        const credential = yield* routingCredential;
        return yield* read(
          credential === null
            ? ref
            : { ...ref, [credentialNamespace]: credential.credentialFingerprint },
          ...args,
        );
      });

  return PullRequestService.of({
    withSharedProjectReads,
    withRoutingCredential,
    list,
    summary: credentialCached(summary),
    batchesReads,
    stack: credentialCached(stack),
    subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    subscribeStateChanges: PubSub.subscribe(stateChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    subscribeRefreshes: SubscriptionRef.changes(pullRequestRefreshes).pipe(
      Stream.filter((revision) => revision > 0),
    ),
    subscribeLinkedThreadRefreshes: SubscriptionRef.changes(linkedThreadRefreshes).pipe(
      Stream.filter((revision) => revision > 0),
    ),
    notifyLinkedThreadsChanged,
    refreshAfterTurn,
    detail: credentialCached(detail),
    checks: credentialCached(checks),
    watchFingerprint: credentialCached(watchFingerprint),
    activity: credentialCached(activity),
    changes,
    servesProject,
    addressedProject,
    threadComments,
    diff: credentialCached(diff),
    runAction: runActionAndInvalidate,
    checkLogs,
    rerunChecks,
    update: invalidatedByMutation(update),
    comment: invalidatedByMutation(comment),
    submitReview: invalidatedByMutation(submitReview),
    respondToThreads: invalidatedByMutation(respondToThreads),
    requestReviewers: invalidatedByMutation(requestReviewers),
    setLabels: invalidatedByMutation(setLabels),
    invalidate,
  });
});

export const layer = Layer.effect(PullRequestService, make);

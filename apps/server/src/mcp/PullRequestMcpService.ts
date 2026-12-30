import {
  CommandId,
  type PullRequestRef,
  type PullRequestReviewCommentDraft,
  type PullRequestState,
  type PullRequestWatchUntil,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as GitManager from "../git/GitManager.ts";
import { beginAgentPullRequestEnd } from "../orchestration-v2/pullRequestWatch.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import {
  defaultPullRequestTarget,
  resolveBranchTarget,
  resolveTarget,
  type ResolvedTarget,
} from "../pullRequest/pullRequestTarget.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { isHeadSha } from "../pullRequest/PullRequestWrites.ts";
import { reviewPositionInPatch } from "../pullRequest/pullRequestReviewPosition.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestIdentityOf,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { loadFencedShell, siblingSeats, targetNotFound, unavailable } from "./threadAccess.ts";
import {
  alreadyEndedWatchNext,
  type CheckLogsInput,
  type CheckLogsResult,
  CHECKS_ALREADY_PASSED_WATCH_NEXT,
  CHILD_PULL_REQUEST_REPORT_NEXT,
  type CreatePullRequestInput,
  type CreatePullRequestResult,
  forgeFailure,
  type LinkPullRequestInput,
  type LinkPullRequestResult,
  type LinkPullRequestsResult,
  type ListPullRequestsInput,
  type ListPullRequestsResult,
  type ListThreadPullRequestsInput,
  type ListThreadPullRequestsResult,
  type MergePullRequestInput,
  type MergePullRequestResult,
  NO_WATCH_ARMED_NEXT,
  PullRequestCursorInvalidError,
  PullRequestForgeError,
  type PullRequestIdentity,
  PullRequestLinkFailedError,
  PullRequestListFailedError,
  PullRequestNothingToDoError,
  PullRequestProjectNotFoundError,
  type PullRequestReadSection,
  type PullRequestTargetInput,
  PullRequestThreadRequiredError,
  type PullRequestToolError,
  PullRequestUnlinkFailedError,
  type ReadPullRequestInput,
  type ReadPullRequestResult,
  type RerunChecksInput,
  type RerunChecksResult,
  type RespondToPullRequestInput,
  type RespondToPullRequestResult,
  type ReviewLineComment,
  type ReviewPullRequestInput,
  type ThreadPullRequestEntry,
  type ThreadPullRequestInput,
  type UnlinkPullRequestInput,
  type UnlinkPullRequestResult,
  type UnlinkPullRequestsResult,
  type UpdatePullRequestInput,
  type WatchPullRequestInput,
  type WatchPullRequestResult,
} from "./pullRequests/errors.ts";
import {
  createOnceApproved,
  isPushHooksUnapproved,
  PUSH_HOOKS_SKIPPED,
  type PushHooks,
} from "./pullRequests/pushHooks.ts";
import { listCursors, makeReadSections, readCursors } from "./pullRequests/read.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

const watchFeedback = ({ state, checksState, watching }: WatchPullRequestResult) => {
  if (state !== undefined) return { next: alreadyEndedWatchNext(state) };
  if (!watching) return {};
  switch (checksState) {
    case "passing":
      return { checksState, next: CHECKS_ALREADY_PASSED_WATCH_NEXT };
    case "failing":
      return {
        checksState,
        next: "Checks already failed. Inspect the failures now with ci_logs.",
      };
    case "pending":
      return {
        checksState,
        next: "Checks are pending. End your turn and wait for the watch to wake you.",
      };
    default:
      return {};
  }
};

/** Diff pages searched for review comment lines; a PR past this is too big to review by line. */
const REVIEW_DIFF_PAGES = 10;

function entryOf(
  link: ThreadPullRequestLink,
  chains: ReturnType<typeof resolveThreadPullRequestChains>,
): ThreadPullRequestEntry {
  const key = threadPullRequestKeyOf(link);
  let stack: ThreadPullRequestEntry["stack"] = null;
  for (const chain of chains) {
    if (chain.layers.length < 2) continue;
    const index = chain.layers.findIndex((layer) => threadPullRequestKeyOf(layer) === key);
    if (index !== -1) {
      stack = { kind: chain.kind, position: chain.depths[index]! + 1, size: chain.layers.length };
      break;
    }
  }
  return {
    ...threadPullRequestIdentityOf(link),
    url: link.url,
    source: link.source,
    watching: link.watch !== undefined,
    state: link.snapshot?.state ?? null,
    title: link.snapshot?.title ?? null,
    headBranch: link.snapshot?.headBranch ?? null,
    baseBranch: link.snapshot?.baseBranch ?? null,
    isDraft: link.snapshot?.isDraft ?? null,
    stack,
  };
}

const PULL_REQUEST_LIST_PAGE_SIZE = 50;

// A total order that survives unlinking: the cursor names a position, not an index, so removing
// PRs already returned cannot skip later ones. PRs linked in one call share `linkedAt`.
function pullRequestListPosition(link: ThreadPullRequestLink): string {
  return [link.linkedAt, link.host, link.repository, String(link.number).padStart(10, "0")].join(
    " ",
  );
}

export function listThreadPullRequests(
  thread: Pick<OrchestrationV2ThreadShell, "pullRequests">,
  cursor?: string,
  states?: ReadonlyArray<PullRequestState>,
): ListThreadPullRequestsResult {
  const chains = resolveThreadPullRequestChains(thread.pullRequests ?? []);
  const after = visibleThreadPullRequests(thread.pullRequests ?? [])
    .filter((link) => states === undefined || states.includes(link.snapshot?.state ?? "open"))
    .map((link) => ({ link, position: pullRequestListPosition(link) }))
    .filter(({ position }) => cursor === undefined || position > cursor)
    .toSorted((left, right) => (left.position < right.position ? -1 : 1));
  const page = after.slice(0, PULL_REQUEST_LIST_PAGE_SIZE);
  const pageKeys = new Set(page.map(({ link }) => threadPullRequestKeyOf(link)));
  return {
    pullRequests: page.map(({ link }) => entryOf(link, chains)),
    // Stacks with a pull request on this page, whole.
    chains: chains
      .filter((chain) => chain.layers.some((layer) => pageKeys.has(threadPullRequestKeyOf(layer))))
      .map((chain) => ({
        kind: chain.kind,
        numbers: chain.layers.map((layer) => layer.number),
      })),
    nextCursor: after.length > page.length ? page.at(-1)!.position : null,
  };
}

type Operation<Input, Output> = (
  params: Input,
) => Effect.Effect<Output, PullRequestToolError, McpInvocationContext.McpInvocationContext>;

/** The pull request tools' work; their handlers only declare each tool's access. */
// @effect-diagnostics-next-line leakingRequirements:off -- each call reads its own MCP invocation, as a handler would.
export class PullRequestMcpService extends Context.Service<
  PullRequestMcpService,
  {
    readonly link: Operation<LinkPullRequestInput, LinkPullRequestResult | LinkPullRequestsResult>;
    readonly unlink: Operation<
      UnlinkPullRequestInput,
      | UnlinkPullRequestResult
      | UnlinkPullRequestsResult
      | { readonly unlinked: ReadonlyArray<UnlinkPullRequestResult> }
    >;
    readonly listThread: Operation<ListThreadPullRequestsInput, ListThreadPullRequestsResult>;
    readonly watch: Operation<WatchPullRequestInput, WatchPullRequestResult>;
    readonly read: Operation<ReadPullRequestInput, ReadPullRequestResult>;
    readonly list: Operation<ListPullRequestsInput, ListPullRequestsResult>;
    readonly create: Operation<CreatePullRequestInput, CreatePullRequestResult>;
    readonly update: Operation<UpdatePullRequestInput, PullRequestIdentity>;
    readonly respond: Operation<RespondToPullRequestInput, RespondToPullRequestResult>;
    readonly review: Operation<ReviewPullRequestInput, PullRequestIdentity>;
    readonly merge: Operation<MergePullRequestInput, MergePullRequestResult>;
    readonly ciLogs: Operation<CheckLogsInput, CheckLogsResult>;
    readonly ciRerun: Operation<RerunChecksInput, RerunChecksResult>;
  }
>()("hobotnica/mcp/PullRequestMcpService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const watches = yield* PullRequestWatchService.PullRequestWatchService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const git = yield* GitManager.GitManager;
  const readSections = yield* makeReadSections;
  const random = yield* SecureRandom.SecureRandom;

  const commandId = (tag: string, threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:${tag}:${threadId}:${uuid}`)),
    );

  const callerSiblings = Effect.fn("PullRequestsToolkit.callerSiblings")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    target: ThreadId,
  ) {
    const caller =
      scope.thread === undefined || scope.thread.threadId === target
        ? null
        : yield* engine.getThreadShell(scope.thread.threadId).pipe(Effect.mapError(unavailable));
    return yield* siblingSeats(engine, caller ?? undefined);
  });

  const requireThread = Effect.fn("PullRequestsToolkit.requireThread")(function* (
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestListFailedError
      | typeof PullRequestForgeError,
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* new PullRequestThreadRequiredError();
    }
    const { shell, siblings } = yield* loadFencedShell(
      engine,
      callerSiblings(scope, threadId),
      threadId,
      (cause) => new Failure({ cause }),
    );
    if (shell === null) {
      return yield* targetNotFound(
        engine,
        scope,
        siblings,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    return shell;
  });

  const projectOf = (
    thread: OrchestrationV2ThreadShell,
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestForgeError,
  ) =>
    pullRequests
      .addressedProject(thread.projectId)
      .pipe(Effect.mapError((cause) => new Failure({ cause })));

  const dispatchFailure =
    (Failure: typeof PullRequestLinkFailedError | typeof PullRequestUnlinkFailedError) =>
    <E>(
      cause: Cause.Cause<E>,
    ): Effect.Effect<never, PullRequestLinkFailedError | PullRequestUnlinkFailedError> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(new Failure({ cause }));

  // The domain service owns the registration span.
  const setWatching = Effect.fnUntraced(function* (
    input: PullRequestTargetInput & { readonly until?: PullRequestWatchUntil | undefined },
    watching: boolean,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new PullRequestThreadRequiredError();
    return yield* watches
      .setWatching({ threadId, target: input, watching, until: input.until })
      .pipe(
        Effect.map((result) => ({ ...result, ...watchFeedback(result) })),
        Effect.catchTags({
          PullRequestWatchThreadNotFoundError: (error) =>
            callerSiblings(scope, error.threadId).pipe(
              Effect.flatMap((siblings) =>
                targetNotFound(engine, scope, siblings, error.threadId, error.message),
              ),
            ),
        }),
      );
  });

  // Layers below the target are pinned to the heads read here; the host refuses if any moved.
  const stackMergeScope = Effect.fnUntraced(function* (
    ref: PullRequestRef,
    input: { readonly expectedHeadSha: string },
  ) {
    const stack = yield* pullRequests
      .stack(ref, { bypassCache: true })
      .pipe(Effect.mapError(forgeFailure));
    const end = stack?.layers.findIndex((layer) => layer.number === ref.number) ?? -1;
    if (stack === null || end === -1)
      return yield* new PullRequestForgeError({
        detail: `PR #${ref.number} is not in a stack this host can merge. Merge it without stack.`,
      });
    const expectedStackHeads: Array<{ readonly number: number; readonly headSha: string }> = [];
    const layers = stack.layers.slice(0, end + 1);
    for (const layer of layers) {
      if (layer.state === "merged") continue;
      const headSha =
        layer.number !== ref.number
          ? layer.headSha
          : layer.headSha !== undefined && isHeadSha(layer.headSha, input.expectedHeadSha)
            ? layer.headSha
            : input.expectedHeadSha;
      if (headSha === undefined)
        return yield* new PullRequestForgeError({
          detail: `The host did not report PR #${layer.number}'s head, so the stack cannot be pinned. Try again.`,
        });
      expectedStackHeads.push({ number: layer.number, headSha });
    }
    return {
      stackNumber: stack.number,
      expectedStackHeads,
      openNumbers: layers.filter(({ state }) => state === "open").map(({ number }) => number),
    };
  });

  /** A login, or org/team whose slug the host takes as a team reviewer. */
  const reviewerNamed = Effect.fn("PullRequestsToolkit.reviewerNamed")(function* (
    name: string,
    repository: string,
  ) {
    const login = name.trim().replace(/^@/, "");
    if (login.length === 0) {
      return yield* new PullRequestForgeError({
        detail: `Invalid reviewer "${name}": pass a username or org/team slug.`,
      });
    }
    const slash = login.indexOf("/");
    if (slash === -1) return { id: login, kind: "user" as const };
    const org = login.slice(0, slash).trim();
    const slug = login.slice(slash + 1).trim();
    if (org.length === 0 || slug.length === 0 || slug.includes("/")) {
      return yield* new PullRequestForgeError({
        detail: `Invalid team reviewer "${name}": pass org/team with non-empty org and team slug.`,
      });
    }
    const owner = repository.split("/")[0]?.trim() ?? "";
    if (owner.length > 0 && org.toLowerCase() !== owner.toLowerCase()) {
      return yield* new PullRequestForgeError({
        detail: `Team reviewer "${name}" must belong to repository owner ${owner}.`,
      });
    }
    return { id: slug, kind: "team" as const };
  });

  /** Line comments placed by the PR's diff, which says whether each line was added, removed, or kept. */
  const reviewComments = Effect.fn("PullRequestsToolkit.reviewComments")(function* (
    ref: PullRequestRef,
    comments: ReadonlyArray<ReviewLineComment>,
  ) {
    if (comments.length === 0) return [];
    const placed = new Map<ReviewLineComment, PullRequestReviewCommentDraft>();
    // Comments whose end line some page showed, so a failure names the line that is missing.
    const lineShown = new Set<ReviewLineComment>();
    const unplaced = () => comments.filter((comment) => !placed.has(comment));
    // Pinned like pull_request_read's diff, so placement reuses the patch that read cached.
    const { headSha, baseSha } = yield* pullRequests
      .detail({ ...ref, allowStale: false })
      .pipe(Effect.mapError(forgeFailure));
    const revision = headSha == null || baseSha == null ? undefined : { headSha, baseSha };
    let cursor: string | undefined;
    for (let page = 0; page < REVIEW_DIFF_PAGES && unplaced().length > 0; page += 1) {
      const diff = yield* pullRequests
        .diff({
          ...ref,
          ...(revision === undefined ? {} : { revision }),
          ...(cursor === undefined ? {} : { cursor }),
        })
        .pipe(Effect.mapError(forgeFailure));
      for (const comment of unplaced()) {
        const side = comment.side ?? "new";
        const position = reviewPositionInPatch(diff.patch, comment.path, comment.line, side);
        const start =
          comment.startLine === undefined
            ? undefined
            : reviewPositionInPatch(diff.patch, comment.path, comment.startLine, side);
        if (position !== null) lineShown.add(comment);
        if (position === null || start === null) continue;
        placed.set(comment, {
          path: comment.path,
          position,
          ...(start === undefined ? {} : { startPosition: start }),
          body: comment.body,
        });
      }
      if (diff.nextCursor === null) break;
      cursor = diff.nextCursor;
    }
    const missing = unplaced()[0];
    if (missing !== undefined) {
      const missingLine =
        missing.startLine !== undefined && lineShown.has(missing)
          ? missing.startLine
          : missing.line;
      return yield* new PullRequestForgeError({
        detail: `${missing.path} line ${missingLine} (${missing.side ?? "new"} side) is not in this PR's diff. Comment on a changed line or one shown around it.`,
      });
    }
    return comments.map((comment) => placed.get(comment)!);
  });

  /** The thread's checkout, its project, and the PR the input names (default: the branch's). */
  const locate = Effect.fn("PullRequestsToolkit.locate")(function* (input: ThreadPullRequestInput) {
    const thread = yield* requireThread(PullRequestForgeError, undefined);
    const project = yield* projectOf(thread, PullRequestForgeError);
    if (project === undefined) {
      return yield* new PullRequestProjectNotFoundError({ repository: input.repository ?? "" });
    }
    if (input.url !== undefined && (input.number !== undefined || input.repository !== undefined))
      return yield* new PullRequestNothingToDoError({ detail: "Pass exactly one target form." });
    const target =
      input.url === undefined && input.number === undefined && input.repository === undefined
        ? (yield* resolveBranchTarget(thread, project, ({ host, repository, number }) =>
            pullRequests
              .summary(
                { projectId: project.id, host, repository, number, allowStale: false },
                { bypassCache: true },
              )
              .pipe(Effect.mapError(forgeFailure)),
          )).target
        : yield* resolveTarget(
            input.url !== undefined
              ? { url: input.url }
              : { number: input.number, repository: input.repository },
            project,
          );
    const ref: PullRequestRef = {
      projectId: project.id,
      host: target.host,
      repository: target.repository,
      number: target.number,
    };
    return { thread, project, target, ref };
  });

  const mutateWatches = Effect.fn("PullRequestsToolkit.mutateWatches")(function* <A, E, R>(
    thread: OrchestrationV2ThreadShell,
    targets: ReadonlyArray<ThreadPullRequestKey>,
    action: Effect.Effect<A, E, R>,
    ended: (target: ThreadPullRequestKey, exit: Exit.Exit<A, E>) => Effect.Effect<boolean>,
  ) {
    const live = yield* engine.getThreadShell(thread.id).pipe(Effect.mapError(forgeFailure));
    const watched =
      live === null
        ? []
        : threadPullRequestsOf(live).flatMap((link) =>
            link.watch !== undefined &&
            targets.some((target) => threadPullRequestKeysEqual(link, target))
              ? [{ target: link, watch: link.watch }]
              : [],
          );
    if (watched.length === 0) return yield* action;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        watched.map(({ target, watch }) =>
          beginAgentPullRequestEnd(pullRequests, thread.id, target, watch),
        ),
      ),
      () =>
        action.pipe(
          Effect.onExit((exit) =>
            Effect.forEach(
              watched,
              ({ target, watch }) =>
                Effect.gen(function* () {
                  if (!(yield* ended(target, exit))) return;
                  yield* engine.dispatch({
                    type: "thread.pull-request-watch.sync",
                    commandId: yield* commandId("mcp-pr-ended", thread.id),
                    threadId: thread.id,
                    host: target.host,
                    repository: target.repository,
                    number: target.number,
                    startedAt: watch.startedAt,
                    ...(watch.generation === undefined ? {} : { generation: watch.generation }),
                    watch: null,
                  });
                }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not end the pull request watch.", error),
                  ),
                ),
              { discard: true },
            ),
          ),
        ),
      (releases) => Effect.sync(() => releases.forEach((release) => release())),
    );
  });

  const identityOf = (target: ResolvedTarget) => ({
    host: target.host,
    repository: target.repository,
    number: target.number,
    url: target.url,
  });

  /**
   * Forgets the watch's finished-checks answer, as a rerun, a new run on the same head, or a
   * reopened pull request makes it stale. The host action already happened, so a failed reopen
   * only logs.
   */
  const reopenWatchedChecks = Effect.fn("PullRequestsToolkit.reopenWatchedChecks")(function* (
    thread: OrchestrationV2ThreadShell,
    target: ResolvedTarget,
    tag: string,
  ) {
    // The shell from before the action can miss a watch its own run started since, or hold an
    // answer that run cleared.
    const live = yield* engine
      .getThreadShell(thread.id)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "reading the thread before reopening its watch's checks failed",
            cause,
          ).pipe(Effect.as(null)),
        ),
      );
    const pullRequest = normalizeThreadPullRequestKey(target);
    const watched =
      live !== null &&
      threadPullRequestsOf(live).some(
        (link) =>
          threadPullRequestKeysEqual(link, pullRequest) && link.watch?.checksPending !== undefined,
      );
    if (!watched) return;
    yield* engine
      .dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: yield* commandId(tag, thread.id),
        threadId: thread.id,
        pullRequest,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reopening a watch's checks after a host action failed", cause),
        ),
      );
  });

  const linkToThread = Effect.fn("PullRequestsToolkit.linkToThread")(function* (
    thread: OrchestrationV2ThreadShell,
    target: ResolvedTarget,
  ) {
    if (
      threadPullRequestsOf(thread).some(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      )
    ) {
      return;
    }
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId: yield* commandId("mcp-pr-create", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        source: "created",
      })
      .pipe(Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)));
  });

  const linkOne = Effect.fn("PullRequestsToolkit.linkOne")(function* (
    input: PullRequestTargetInput,
  ) {
    const thread = yield* requireThread(PullRequestLinkFailedError, input.threadId);
    const next =
      thread.lineage.relationshipToParent === "subagent"
        ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
        : {};
    const project = yield* projectOf(thread, PullRequestLinkFailedError);
    const target = yield* resolveTarget(defaultPullRequestTarget(input, thread), project);
    const existing = threadPullRequestsOf(thread).find((link) =>
      threadPullRequestKeysEqual(link, target),
    );
    if (existing && existing.source !== "stack-dismissed")
      return { ...target, alreadyLinked: true, ...next };
    const alreadyLinked = yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId: yield* commandId("mcp-pr-link", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        source: "agent",
      })
      .pipe(
        Effect.as(false),

        Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)),
      );
    return { ...target, alreadyLinked, ...next };
  });
  const linkMany = Effect.fn("PullRequestsToolkit.linkMany")(function* (
    threadId: PullRequestTargetInput["threadId"],
    urls: NonNullable<LinkPullRequestInput["urls"]>,
  ) {
    const thread = yield* requireThread(PullRequestLinkFailedError, threadId);
    const targets: Array<ResolvedTarget> = [];
    const invalidUrls: Array<string> = [];
    for (const url of urls) {
      const target = yield* resolveTarget({ url }, undefined).pipe(Effect.option);
      if (Option.isNone(target)) invalidUrls.push(url);
      else if (!targets.some((seen) => threadPullRequestKeysEqual(seen, target.value)))
        targets.push(target.value);
    }
    const links = threadPullRequestsOf(thread);
    const isLinked = (target: ResolvedTarget) =>
      links.some(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      );
    const fresh = targets.filter((target) => !isLinked(target));
    const alreadyLinked = targets.filter(isLinked);
    yield* Effect.forEach(fresh, (target) =>
      Effect.gen(function* () {
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: yield* commandId("mcp-pr-link", thread.id),
          threadId: thread.id,
          host: target.host,
          repository: target.repository,
          number: target.number,
          url: target.url,
          source: "agent",
        });
      }).pipe(Effect.catchCause(dispatchFailure(PullRequestLinkFailedError))),
    );
    const byRepository = (prs: ReadonlyArray<ResolvedTarget>) =>
      [...Map.groupBy(prs, (pr) => `${pr.host}/${pr.repository}`).values()].map((group) => ({
        host: group[0]!.host,
        repository: group[0]!.repository,
        numbers: group.map((pr) => pr.number),
      }));
    return {
      linked: byRepository(fresh),
      alreadyLinked: byRepository(alreadyLinked),
      linkedCount: targets.length,
      ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      ...(thread.lineage.relationshipToParent === "subagent"
        ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
        : {}),
    };
  });
  const unlinkTarget = Effect.fn("PullRequestsToolkit.unlinkTarget")(function* (
    thread: { readonly id: ThreadId },
    links: ReturnType<typeof threadPullRequestsOf>,
    target: ResolvedTarget,
  ) {
    if (
      !links.some(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      )
    )
      return {
        host: target.host,
        repository: target.repository,
        number: target.number,
        wasLinked: false,
      };
    const wasLinked = yield* engine
      .dispatch({
        type: "thread.pull-request.unlink",
        commandId: yield* commandId("mcp-pr-unlink", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
      })
      .pipe(
        Effect.as(true),

        Effect.catchCause(dispatchFailure(PullRequestUnlinkFailedError)),
      );
    return {
      host: target.host,
      repository: target.repository,
      number: target.number,
      wasLinked,
    };
  });
  const unlinkOne = Effect.fn("PullRequestsToolkit.unlinkOne")(function* (
    input: PullRequestTargetInput,
  ) {
    const thread = yield* requireThread(PullRequestUnlinkFailedError, input.threadId);
    const project = yield* projectOf(thread, PullRequestUnlinkFailedError);
    const target = yield* resolveTarget(defaultPullRequestTarget(input, thread), project);
    return yield* unlinkTarget(thread, threadPullRequestsOf(thread), target);
  });
  const unlinkByState = Effect.fn("PullRequestsToolkit.unlinkByState")(function* (
    threadId: PullRequestTargetInput["threadId"],
    states: NonNullable<UnlinkPullRequestInput["states"]>,
  ) {
    const thread = yield* requireThread(PullRequestUnlinkFailedError, threadId);
    const visible = visibleThreadPullRequests(threadPullRequestsOf(thread));
    const matching = visible.flatMap((link) => {
      const state = link.snapshot?.state;
      return state !== undefined && states.includes(state)
        ? [{ ...normalizeThreadPullRequestKey(link), state }]
        : [];
    });
    yield* Effect.forEach(matching, ({ host, repository, number }) =>
      Effect.gen(function* () {
        yield* engine.dispatch({
          type: "thread.pull-request.unlink",
          commandId: yield* commandId("mcp-pr-unlink", thread.id),
          threadId: thread.id,
          host,
          repository,
          number,
        });
      }).pipe(Effect.catchCause(dispatchFailure(PullRequestUnlinkFailedError))),
    );
    // Numbers grouped by repository and state keep a large batch's result small.
    const groups = Map.groupBy(matching, (pr) => `${pr.host}/${pr.repository}/${pr.state}`);
    return {
      unlinked: [...groups.values()].map((prs) => ({
        host: prs[0]!.host,
        repository: prs[0]!.repository,
        state: prs[0]!.state,
        numbers: prs.map((pr) => pr.number),
      })),
      unlinkedCount: matching.length,
      remaining: visible.length - matching.length,
    };
  });

  const ambiguousTarget = () =>
    new PullRequestNothingToDoError({ detail: "Pass exactly one target form." });
  return PullRequestMcpService.of({
    link: Effect.fn("PullRequestMcpService.link")(function* (input) {
      if (input.urls === undefined) return yield* linkOne(input);
      if (
        input.url !== undefined ||
        input.repository !== undefined ||
        input.number !== undefined ||
        input.host !== undefined
      )
        return yield* ambiguousTarget();
      return yield* linkMany(input.threadId, input.urls);
    }),
    unlink: Effect.fn("PullRequestMcpService.unlink")(function* (input) {
      const { urls, states, ...target } = input;
      if (urls === undefined && states === undefined) return yield* unlinkOne(target);
      if (
        (urls !== undefined && states !== undefined) ||
        target.url !== undefined ||
        target.repository !== undefined ||
        target.number !== undefined ||
        target.host !== undefined
      )
        return yield* ambiguousTarget();
      if (states !== undefined) return yield* unlinkByState(target.threadId, states);
      const thread = yield* requireThread(PullRequestUnlinkFailedError, input.threadId);
      const targets = yield* Effect.forEach(urls ?? [], (url) => resolveTarget({ url }, undefined));
      const links = visibleThreadPullRequests(threadPullRequestsOf(thread));
      const unlinked = yield* Effect.forEach(
        targets.filter(
          (target, index) =>
            targets.findIndex((other) => threadPullRequestKeysEqual(other, target)) === index,
        ),
        (target) => unlinkTarget(thread, links, target),
      );
      return { unlinked };
    }),
    listThread: Effect.fn("PullRequestMcpService.listThread")((input) =>
      requireThread(PullRequestListFailedError, input.threadId).pipe(
        Effect.map((thread) => listThreadPullRequests(thread, input.cursor, input.states)),
      ),
    ),
    watch: Effect.fn("PullRequestMcpService.watch")((input) =>
      setWatching(input, input.action !== "unwatch"),
    ),
    read: Effect.fn("PullRequestMcpService.read")(
      function* (input) {
        if (input.cursor !== undefined && input.diffCursor !== undefined)
          return yield* new PullRequestCursorInvalidError({});
        const value = input.diffCursor ?? input.cursor;
        const cursor = value === undefined ? undefined : yield* readCursors.decode(value);
        if (input.diffCursor !== undefined && (cursor === undefined || !("diff" in cursor)))
          return yield* new PullRequestCursorInvalidError({});
        const { target, ref, thread, project } = yield* locate(input);
        // A cursor continues the one section it came from, with that read's options.
        const sections: ReadonlyArray<PullRequestReadSection> =
          cursor === undefined
            ? input.diffPath === undefined
              ? (input.include ?? [])
              : [...(input.include ?? []), "diff"]
            : "diff" in cursor
              ? [
                  ...(cursor.diff.includeDiff ? ["diff" as const] : []),
                  ...(cursor.diff.includeFiles ? ["files" as const] : []),
                ]
              : "fullComment" in cursor
                ? ["comments"]
                : [
                    ...(cursor.threads === null ? [] : (["threads"] as const)),
                    ...(cursor.comments === null ? [] : (["comments"] as const)),
                  ];
        const includeResolved =
          cursor !== undefined && "includeResolved" in cursor
            ? cursor.includeResolved
            : input.includeResolved === true;
        return {
          ...identityOf(target),
          ...(yield* readSections(
            ref,
            thread.worktreePath ?? project.workspaceRoot,
            sections,
            includeResolved,
            cursor,
            input.diffPath,
            input.includePassingChecks === true,
          )),
        };
      },
      (effect) => pullRequests.withSharedProjectReads(effect),
    ),
    list: Effect.fn("PullRequestMcpService.list")(function* (input) {
      const thread = yield* requireThread(PullRequestForgeError, undefined);
      const listed = yield* pullRequests
        .list({
          projectId: thread.projectId,
          state: input.state ?? "open",
          involvement: input.involvement ?? "all",
          brief: true,
          limit: input.limit ?? 30,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.cursor === undefined
            ? {}
            : { cursors: yield* listCursors.decode(input.cursor) }),
        })
        .pipe(Effect.mapError(forgeFailure));
      const failure = listed.errors[0];
      if (listed.entries.length === 0 && failure !== undefined) {
        return yield* new PullRequestForgeError({ detail: failure.message });
      }
      return {
        pullRequests: listed.entries.map((entry) => ({
          number: entry.number,
          title: entry.title,
          url: entry.url,
          author: entry.author?.login ?? null,
          headBranch: entry.headBranch,
          baseBranch: entry.baseBranch,
          state: entry.state,
          isDraft: entry.isDraft,
          reviewDecision: entry.reviewDecision ?? null,
          checksState: entry.checksState ?? null,
          updatedAt: entry.updatedAt,
        })),
        truncated: listed.truncated,
        nextCursor:
          Object.keys(listed.nextCursors).length === 0
            ? null
            : listCursors.encode(listed.nextCursors),
      };
    }),
    create: Effect.fn("PullRequestMcpService.create")(function* (input) {
      const thread = yield* requireThread(PullRequestForgeError, undefined);
      const project = yield* projectOf(thread, PullRequestForgeError);
      if (project === undefined) {
        return yield* new PullRequestProjectNotFoundError({ repository: "" });
      }
      const cwd = thread.worktreePath ?? project.workspaceRoot;
      const create = (pushHooks?: PushHooks) =>
        git
          .createPullRequest({
            cwd,
            headBranch: input.head,
            projectId: project.id,
            threadId: thread.id,
            title: input.title,
            body: input.body,
            baseBranch: input.base,
            draft: input.draft,
            private: input.private,
            pushHooks,
          })
          .pipe(
            Effect.mapError((error) =>
              isPushHooksUnapproved(error)
                ? error
                : error._tag === "GitPullRequestNotOpenedError"
                  ? new PullRequestForgeError({
                      detail: `${error.message} ${error.cause.message}`,
                      cause: error,
                    })
                  : forgeFailure(error),
            ),
          );
      // The repository's push hooks are its owner's code. Below Full access the agent's own
      // commands wait for a person, so these do too: by the rule a worktree's commands follow.
      const fullAccess =
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread) === "permitted";
      const { created, hooksSkipped } = fullAccess
        ? {
            created: yield* create().pipe(
              Effect.catchTags({ GitPushHooksUnapprovedError: forgeFailure }),
            ),
            hooksSkipped: false,
          }
        : yield* createOnceApproved(cwd, create);
      if (created.url === undefined) {
        return yield* new PullRequestForgeError({
          detail:
            "The host accepted the PR but does not list it yet. Find it with pull_request_list.",
        });
      }
      const target = yield* resolveTarget({ url: created.url }, project);
      const notes: string[] = hooksSkipped ? [PUSH_HOOKS_SKIPPED] : [];
      if (created.notDrafted !== undefined)
        notes.push(`The PR is open but was not made a draft. ${created.notDrafted}`);
      yield* linkToThread(thread, target).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            notes.push(`${error.message} Use link_pull_request with this URL.`);
          }),
        ),
      );
      const until = input.watch;
      const watch =
        until === undefined
          ? {}
          : yield* watches
              .setWatching({
                threadId: thread.id,
                target,
                watching: true,
                until,
              })
              .pipe(
                Effect.map((result) => ({
                  ...watchFeedback(result),
                  ...(result.watching
                    ? { watch: until }
                    : { watchError: "The pull request already ended." }),
                })),
                Effect.catch((error) => Effect.succeed({ watchError: error.message })),
              );
      return {
        ...identityOf(target),
        ...watch,
        headBranch: created.headBranch,
        headSha: created.headSha ?? null,
        created: created.status === "created",
        ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
        ...(until === undefined && thread.lineage.relationshipToParent !== "subagent"
          ? { next: NO_WATCH_ARMED_NEXT }
          : {}),
        ...(thread.lineage.relationshipToParent === "subagent"
          ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
          : {}),
      };
    }),
    update: Effect.fn("PullRequestMcpService.update")(function* (input) {
      if (
        input.title === undefined &&
        input.body === undefined &&
        input.ready === undefined &&
        input.state === undefined &&
        input.addLabels === undefined &&
        input.removeLabels === undefined &&
        input.requestReviewers === undefined &&
        input.updateBranch !== true
      ) {
        return yield* new PullRequestNothingToDoError({
          detail:
            "Pass title, body, ready, state, addLabels, removeLabels, requestReviewers, or updateBranch.",
        });
      }
      const { target, ref, thread } = yield* locate(input);
      // An invalid reviewer refuses the whole update before any other write lands.
      const reviewers =
        input.requestReviewers === undefined
          ? undefined
          : yield* Effect.forEach(input.requestReviewers, (name) =>
              reviewerNamed(name, target.repository),
            );
      const applied: Array<string> = [];
      const runStep = <A, E extends { readonly message: string }>(
        step: string,
        effect: Effect.Effect<A, E>,
      ) =>
        effect.pipe(
          Effect.tap(() => Effect.sync(() => applied.push(step))),
          Effect.mapError((error) => {
            const mapped = forgeFailure(error);
            if (applied.length === 0) return mapped;
            return new PullRequestForgeError({
              detail: `Applied ${applied.join(", ")}, but ${step} failed: ${mapped.message} Re-read the pull request before retrying only the remaining updates.`,
              cause: error,
            });
          }),
        );
      if (input.title !== undefined || input.body !== undefined) {
        const step = [
          input.title !== undefined ? "title" : undefined,
          input.body !== undefined ? "body" : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join("/");
        yield* runStep(
          step,
          pullRequests.update({
            ...ref,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          }),
        );
      }
      for (const [step, labels, appliedFlag] of [
        ["addLabels", input.addLabels, true],
        ["removeLabels", input.removeLabels, false],
      ] as const) {
        if (labels !== undefined) {
          yield* runStep(step, pullRequests.setLabels({ ...ref, labels, applied: appliedFlag }));
        }
      }
      if (reviewers !== undefined) {
        yield* runStep(
          "requestReviewers",
          pullRequests.requestReviewers({
            ...ref,
            reviewers,
            requested: true,
          }),
        );
      }
      if (input.updateBranch === true) {
        yield* runStep("updateBranch", pullRequests.runAction({ ...ref, action: "update-branch" }));
        yield* reopenWatchedChecks(thread, target, "mcp-pr-update-branch-checks");
      }
      if (input.ready !== undefined) {
        yield* runStep(
          input.ready ? "ready" : "draft",
          pullRequests.runAction({ ...ref, action: input.ready ? "ready" : "draft" }),
        );
        // Marking ready for review starts a new workflow run on the same head.
        if (input.ready) yield* reopenWatchedChecks(thread, target, "mcp-pr-ready-checks");
      }
      if (input.state !== undefined) {
        const step = input.state === "closed" ? "close" : "reopen";
        const change = runStep(
          step,
          pullRequests.runAction({
            ...ref,
            action: step,
            replyWithSummary: true,
          }),
        );
        yield* input.state === "closed"
          ? mutateWatches(thread, [target], change, (_, exit) =>
              Effect.succeed(
                Exit.isSuccess(exit) && (exit.value === undefined || exit.value.state === "closed"),
              ),
            )
          : change.pipe(
              Effect.andThen(reopenWatchedChecks(thread, target, "mcp-pr-reopen-checks")),
            );
      }
      return identityOf(target);
    }),
    respond: Effect.fn("PullRequestMcpService.respond")(function* (input) {
      if (input.responses !== undefined) {
        if (
          input.body !== undefined ||
          input.reviewThreadId !== undefined ||
          input.resolved !== undefined
        ) {
          return yield* new PullRequestNothingToDoError({
            detail: "Pass responses alone, or body/reviewThreadId/resolved without it.",
          });
        }
        const empty = input.responses.find(
          (response) => response.body === undefined && response.resolved === undefined,
        );
        if (empty !== undefined) {
          return yield* new PullRequestNothingToDoError({
            detail: `Response for ${empty.reviewThreadId} needs body or resolved.`,
          });
        }
        const { target, ref } = yield* locate(input);
        const outcomes = yield* pullRequests
          .respondToThreads({
            ...ref,
            responses: input.responses.map(({ reviewThreadId, ...response }) => ({
              threadId: reviewThreadId,
              ...response,
            })),
          })
          .pipe(Effect.mapError(forgeFailure));
        return {
          ...identityOf(target),
          responses: outcomes.map((outcome) => ({
            reviewThreadId: outcome.threadId,
            replied: outcome.replied,
            resolved: outcome.resolved,
            ...(outcome.error === undefined ? {} : { error: outcome.error.message }),
          })),
        };
      }
      if (
        input.body === undefined &&
        (input.reviewThreadId === undefined || input.resolved === undefined)
      ) {
        return yield* new PullRequestNothingToDoError({
          detail: "Pass body, or reviewThreadId with resolved.",
        });
      }
      if (input.reviewThreadId === undefined && input.resolved !== undefined) {
        return yield* new PullRequestNothingToDoError({
          detail: "resolved needs reviewThreadId.",
        });
      }
      const { target, ref } = yield* locate(input);
      const reviewThreadId = input.reviewThreadId;
      if (reviewThreadId === undefined) {
        if (input.body !== undefined)
          yield* pullRequests
            .comment({ ...ref, body: input.body })
            .pipe(Effect.mapError(forgeFailure));
      } else {
        const [outcome] = yield* pullRequests
          .respondToThreads({
            ...ref,
            responses: [{ threadId: reviewThreadId, body: input.body, resolved: input.resolved }],
          })
          .pipe(Effect.mapError(forgeFailure));
        const error = outcome?.error;
        if (error !== undefined) {
          return yield* outcome?.replied === true
            ? new PullRequestForgeError({
                // A retry with the body would post the reply twice.
                detail: `The reply was posted, but setting resolved failed: ${error.message} Retry without body.`,
                cause: error,
              })
            : forgeFailure(error);
        }
      }
      return {
        ...identityOf(target),
        replied: input.body !== undefined,
        resolved: input.resolved ?? null,
      };
    }),
    review: Effect.fn("PullRequestMcpService.review")(function* (input) {
      if (input.verdict === "approve" && input.expectedHeadSha === undefined) {
        return yield* new PullRequestForgeError({
          detail:
            "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.",
        });
      }
      const { target, ref } = yield* locate(input);
      const comments = yield* reviewComments(ref, input.comments ?? []);
      yield* pullRequests
        .submitReview({
          ...ref,
          verdict: input.verdict,
          body: input.body ?? "",
          comments,
          ...(input.expectedHeadSha === undefined
            ? {}
            : { expectedHeadSha: input.expectedHeadSha }),
        })
        .pipe(Effect.mapError(forgeFailure));
      return identityOf(target);
    }),
    merge: Effect.fn("PullRequestMcpService.merge")(function* (input) {
      const { target, ref, thread } = yield* locate(input);
      if (
        input.disableAutoMerge === true &&
        (input.auto === true || input.stack === true || input.method !== undefined)
      )
        return yield* new PullRequestNothingToDoError({
          detail: "Use disableAutoMerge by itself.",
        });
      const { expectedHeadSha } = input;
      if (input.disableAutoMerge !== true && expectedHeadSha === undefined)
        return yield* new PullRequestNothingToDoError({
          detail: "Pass expectedHeadSha from pull_request_read.",
        });
      const stack =
        input.stack === true && expectedHeadSha !== undefined
          ? yield* stackMergeScope(ref, { expectedHeadSha })
          : undefined;
      const mutation = pullRequests
        .runAction({
          ...ref,
          replyWithSummary: true,
          threadId: thread.id,
          action:
            input.disableAutoMerge === true
              ? "disable-auto-merge"
              : input.auto === true
                ? "enable-auto-merge"
                : "merge",
          ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
          ...(input.method === undefined ? {} : { mergeMethod: input.method }),
          ...(stack === undefined
            ? {}
            : {
                stackNumber: stack.stackNumber,
                expectedStackHeads: stack.expectedStackHeads,
              }),
        })
        .pipe(Effect.mapError(forgeFailure));
      const mergesStack = stack !== undefined && input.auto !== true;
      const reply = yield* input.disableAutoMerge === true
        ? mutation
        : mutateWatches(
            thread,
            mergesStack ? stack.openNumbers.map((number) => ({ ...target, number })) : [target],
            mutation,
            (watched, exit) =>
              mergesStack
                ? pullRequests
                    .summary(
                      { ...ref, number: watched.number, allowStale: false },
                      { bypassCache: true },
                    )
                    .pipe(
                      Effect.match({
                        onFailure: () => false,
                        onSuccess: ({ state }) => state === "merged",
                      }),
                    )
                : Effect.succeed(Exit.isSuccess(exit) && exit.value?.state === "merged"),
          );
      if (reply?.state === "merged") return { ...identityOf(target), state: reply.state };
      return yield* pullRequests
        .summary({ ...ref, allowStale: false }, mergesStack ? { bypassCache: true } : undefined)
        .pipe(
          Effect.match({
            onSuccess: ({ state }) => ({ ...identityOf(target), state }),
            onFailure: (error) => ({
              ...identityOf(target),
              state: null,
              note: `The host accepted ${input.disableAutoMerge ? "disabling auto-merge" : input.auto ? "enabling auto-merge" : "the merge"}, but the follow-up read failed. ${error.message} Verify with pull_request_read before retrying.`,
            }),
          }),
        );
    }),
    ciLogs: Effect.fn("PullRequestMcpService.ciLogs")(function* (input) {
      const { target, ref } = yield* locate(input);
      const checks = yield* pullRequests
        .checkLogs({
          ...ref,
          ...(input.tailLines === undefined ? {} : { tailLines: input.tailLines }),
          ...(input.filter === undefined ? {} : { filter: input.filter }),
          ...(input.failedStepOnly === undefined ? {} : { failedStepOnly: input.failedStepOnly }),
          ...(input.check === undefined ? {} : { check: input.check }),
        })
        .pipe(Effect.mapError(forgeFailure));
      return { ...identityOf(target), checks };
    }),
    ciRerun: Effect.fn("PullRequestMcpService.ciRerun")(function* (input) {
      const { thread, target, ref } = yield* locate(input);
      const checks = yield* pullRequests
        .rerunChecks({ ...ref, ...(input.check === undefined ? {} : { check: input.check }) })
        .pipe(Effect.mapError(forgeFailure));
      // Like a push, a rerun makes a watch's finished checks stale, so the thread keeps working
      // until a read sees them run.
      if (checks.some((check) => check.rerun)) {
        yield* reopenWatchedChecks(thread, target, "mcp-ci-rerun-checks");
      }
      return { ...identityOf(target), checks };
    }),
  });
});

export const layer = Layer.effect(PullRequestMcpService, make);

import {
  normalizeIssueKey,
  OrchestratorMcpFailure,
  threadIssueKeysEqual,
  type IssueRef,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import { assertTargetWithinLimits, loadCaller, siblingSeats } from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  IssueLinkFailedError,
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssuesToolkit,
  IssueTargetIncompleteError,
  type IssueTargetInput,
  IssueThreadNotFoundError,
  IssueThreadRequiredError,
  type ListThreadIssuesResult,
} from "./tools.ts";

/** A resolved reference, with the host the link stores and whether it may be written. */
interface ResolvedTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
}

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
function listThreadIssues(
  thread: Pick<OrchestrationV2ThreadShell, "issues">,
): ListThreadIssuesResult {
  return {
    issues: (thread.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  /** The caller's own thread, read when a tool defaults to it. */
  const callerThread = Effect.fn("IssuesToolkit.callerThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    return scope.thread === undefined
      ? undefined
      : yield* engine.getThreadShell(scope.thread.threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((shell) => shell ?? undefined),
        );
  });

  const requireThread = Effect.fn("IssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new IssueThreadRequiredError();
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new IssueLinkFailedError({ cause })),
    );
    const caller = threadId === scope.thread?.threadId ? undefined : yield* callerThread();
    const siblings = yield* siblingSeats(engine, caller);
    if (
      Option.isNone(thread) ||
      thread.value.deletedAt !== null ||
      (yield* siblings.isSibling(thread.value))
    ) {
      return yield* new IssueThreadNotFoundError({ threadId });
    }
    return thread.value;
  });

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const requireProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* (
    requested: ProjectId | undefined,
    select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
  ) {
    // A named project skips the caller's thread, so the capability is checked here too.
    yield* McpInvocationContext.requireMcpCapability("issues");
    const projectId = requested ?? (yield* callerThread())?.projectId;
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    return yield* issues.projectScope(projectId, select).pipe(
      Effect.catchTags({
        IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
      }),
    );
  });

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * binding, or the caller's thread's project.
   */
  const resolveTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* (
    input: IssueTargetInput,
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    const key = input.key === undefined ? undefined : normalizeIssueKey(input.key);
    // Agents paste an issue's URL as its key as often as they write `#1234` for `1234`.
    const url = input.url ?? (key !== undefined && /^https?:\/\//i.test(key) ? key : undefined);
    if (url !== undefined) {
      const preferred = input.projectId ?? (yield* callerThread())?.projectId;
      const resolved = yield* issues.resolveUrl(url, preferred);
      return { ...resolved, url } satisfies ResolvedTarget;
    }
    if (key === undefined || key.length === 0) return yield* new IssueTargetIncompleteError();
    const scope = yield* requireProjectScope(input.projectId, { key });
    return {
      ...scope,
      key,
      url: null,
      writable: true,
    } satisfies ResolvedTarget;
  });

  /** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
  const identityOf = (target: ResolvedTarget) => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
    ...(target.url === null ? {} : { url: target.url }),
  });

  const refOf = (target: ResolvedTarget): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  const readIssue = (target: ResolvedTarget) => issues.detail(refOf(target));

  /** A link needs the issue's URL, which a key-only reference does not carry; one read fills it. */
  const linkFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new IssueLinkFailedError({ cause }));

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

  return {
    list_issues: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* requireProjectScope(input.projectId);
        const result = yield* issues.list({
          projectId,
          state: input.state ?? "open",
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
          ...(input.involvement === undefined ? {} : { involvement: input.involvement }),
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: result.errors.map((error) => ({
            projectId: error.projectId,
            message: error.message,
          })),
        };
      }),
    ),
    read_issue: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const detail = yield* readIssue(target);
        const page =
          input.commentsCursor === undefined
            ? { comments: detail.comments, nextCursor: detail.commentsCursor }
            : yield* issues.comments({ ...refOf(target), cursor: input.commentsCursor });
        const context = yield* loadCaller();
        const siblings = yield* siblingSeats(context.threads, context.caller);
        const linked = context.scope.capabilities.has("orchestration")
          ? (yield* threadIssues.linkedThreads(target)).threads
          : [];
        const linkedThreads = yield* Effect.filter(
          linked,
          (entry) =>
            Effect.gen(function* () {
              if (
                entry.id === context.caller?.id ||
                (context.caller !== undefined && entry.projectId !== context.caller.projectId)
              )
                return false;
              const shell = yield* engine.getThreadShell(entry.id);
              if (
                shell === null ||
                shell.deletedAt !== null ||
                shell.lineage.relationshipToParent === "subagent" ||
                (yield* siblings.isSibling(shell))
              )
                return false;
              return yield* assertSameLink(context, shell).pipe(
                Effect.andThen(assertTargetWithinLimits(context.limits, shell)),
                Effect.as(true),
              );
            }).pipe(Effect.orElseSucceed(() => false)),
          { concurrency: 4 },
        );
        return {
          ...identityOf(target),
          url: target.url ?? detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
          state: detail.state,
          writable: detail.writable,
          capabilities: detail.capabilities,
          states: detail.states,
          author: detail.author?.login ?? null,
          assignees: detail.assignees.map((actor) => actor.login),
          labels: detail.labels.map((label) => label.name),
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt,
          body: detail.body,
          comments: page.comments.map((comment) => ({
            id: comment.id,
            author: comment.author?.login ?? null,
            body: comment.body,
            createdAt: comment.createdAt,
          })),
          commentsTruncated: page.nextCursor !== null,
          commentsCursor: page.nextCursor,
          linkedThreads,
          linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
            url: pullRequest.url,
            title: pullRequest.title,
            state: pullRequest.state,
            closesIssue: pullRequest.closesIssue,
          })),
        };
      }),
    ),
    create_issue: McpToolAccess.writesWithCapability(
      (input) =>
        Effect.gen(function* () {
          const caller = yield* McpInvocationContext.requireMcpCapability("issues");
          const id = input.threadId ?? caller.thread?.threadId;
          const target =
            input.link !== false && id !== undefined ? yield* requireThread(id) : undefined;
          if (input.link === true && target === undefined)
            return yield* new IssueThreadRequiredError();
          const scope = yield* requireProjectScope(input.projectId ?? target?.projectId, {
            scope: input.scope,
          });
          const created = yield* issues.create({
            ...scope,
            title: input.title,
            body: input.body ?? "",
            labels: input.labels ?? [],
            assignees: input.assignees ?? [],
          });
          const link =
            target === undefined
              ? {}
              : yield* threadIssues
                  .link({
                    threadId: target.id,
                    ref: { ...scope, key: created.key },
                    url: created.url,
                    displayKey: created.displayKey,
                    title: input.title,
                    source: "agent",
                  })
                  .pipe(
                    Effect.as({}),
                    Effect.orElseSucceed(() => ({
                      linkError: "The issue was created but could not be linked.",
                    })),
                  );
          return {
            ...scope,
            ...link,
            key: created.key,
            url: created.url,
            displayKey: created.displayKey,
          };
        }),
      (input) => (input.link === false ? [] : [input.threadId]),
    ),
    comment_on_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        yield* issues.comment({ ...refOf(target), body: input.body });
        return identityOf(target);
      }),
    ),
    set_issue_state: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const { title, body, labels, assignees, state } = input;
        const updatedFields = [
          title !== undefined ? "title" : undefined,
          body !== undefined ? "body" : undefined,
          labels !== undefined ? "labels" : undefined,
          assignees !== undefined ? "assignees" : undefined,
        ].filter((field): field is string => field !== undefined);
        if (updatedFields.length > 0) {
          yield* issues.update({
            ...refOf(target),
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
            ...(labels === undefined ? {} : { labels }),
            ...(assignees === undefined ? {} : { assignees }),
          });
        } else if (state === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass state, title, body, labels, or assignees.",
          });
        }
        if (state !== undefined) {
          yield* issues.setState({ ...refOf(target), state }).pipe(
            Effect.mapError((error) =>
              updatedFields.length === 0
                ? error
                : new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Applied ${updatedFields.join(", ")}, but setState failed: ${error.message} Re-read the issue before retrying only the state change.`,
                  }),
            ),
          );
        }
        return identityOf(target);
      }),
    ),
    link_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const target: ResolvedTarget = yield* resolveTarget({
          ...input,
          projectId: input.projectId ?? thread.projectId,
        });
        // Reading the issue proves it exists and names it for the thread's row.
        const issue = yield* issues.linkMetadata(refOf(target));
        const url = target.url ?? issue.url;
        const { alreadyLinked } = yield* threadIssues
          .link({
            threadId: thread.id,
            ref: refOf(target),
            url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "agent",
          })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url, alreadyLinked };
      }),
    ),
    unlink_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const target = yield* resolveTarget({
          ...input,
          projectId: input.projectId ?? thread.projectId,
        });
        const existing = (thread.issues ?? []).find((link) => threadIssueKeysEqual(link, target));
        if (existing === undefined) return { ...identityOf(target), wasLinked: false };
        // The stored link's own key, so a link written before keys were normalized still matches.
        const { wasLinked } = yield* threadIssues
          .unlink({ threadId: thread.id, key: existing })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url: existing.url, wasLinked };
      }),
    ),
    list_thread_issues: McpToolAccess.reads((input) =>
      requireThread(input.threadId).pipe(Effect.map(listThreadIssues)),
    ),
  } satisfies McpToolAccess.Handlers<typeof IssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssuesToolkit, make);

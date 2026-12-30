import {
  CommandId,
  NonNegativeInt,
  type ProviderApprovalPushHooks,
  type PullRequestActivity,
  PullRequestListCursors,
  type PullRequestRef,
  type PullRequestReviewCommentDraft,
  type PullRequestCheck,
  type PullRequestReviewThread,
  type PullRequestState,
  type PullRequestWatchUntil,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
} from "@hobotnica/contracts";
// @effect-diagnostics nodeBuiltinImport:off -- fingerprints bind opaque cursors to the exact diff slice.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import { makePatchFiles, patchFiles } from "../pullRequest/PullRequestPatchFiles.ts";
import { shortenStatusComment } from "./toolkits/pullRequests/shortenStatusComment.ts";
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
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { siblingSeats, targetNotFound, unavailable } from "./threadAccess.ts";
import {
  type ListThreadPullRequestsResult,
  PullRequestCursorInvalidError,
  PullRequestForgeError,
  PullRequestNothingToDoError,
  type PullRequestReadSection,
  type ReadPullRequestResult,
  type ReviewLineComment,
  type ThreadPullRequestInput,
  PullRequestLinkFailedError,
  PullRequestUnlinkFailedError,
  PullRequestListFailedError,
  type PullRequestTargetInput,
  PullRequestThreadRequiredError,
  PullRequestProjectNotFoundError,
  PullRequestsToolkit,
  type ThreadPullRequestEntry,
  type WatchPullRequestResult,
  alreadyEndedWatchNext,
  CHECKS_ALREADY_PASSED_WATCH_NEXT,
  CHILD_PULL_REQUEST_REPORT_NEXT,
  NO_WATCH_ARMED_NEXT,
} from "./toolkits/pullRequests/tools.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { Tool } from "effect/ai";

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

const DiffCursor = Schema.Struct({
  sourceKind: Schema.Literals(["whole", "filesPage", "path"]),
  targetKey: Schema.String,
  includeDiff: Schema.Boolean,
  includeFiles: Schema.Boolean,
  sourcePageCursor: Schema.NullOr(Schema.String),
  byteOffset: NonNegativeInt,
  sliceFingerprint: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  baseBranch: Schema.String,
  baseSha: Schema.NullOr(Schema.String),
  diffPath: Schema.NullOr(Schema.String),
});
const fingerprintDiff = (
  identity: ReadonlyArray<string | number | boolean | null | undefined>,
  patch: Uint8Array,
) => NodeCrypto.createHash("sha256").update(JSON.stringify(identity)).update(patch).digest("hex");

const ReadCursor = Schema.Union([
  Schema.Struct({ diff: DiffCursor }),
  Schema.Struct({ fullComment: Schema.String, targetKey: Schema.String, offset: NonNegativeInt }),
  // Null marks a list the read did not ask for.
  Schema.Struct({
    targetKey: Schema.String,
    threads: Schema.NullOr(NonNegativeInt),
    comments: Schema.NullOr(NonNegativeInt),
    /** Comments of the current batch (initial PR read or host page) that earlier pages returned. */
    threadComments: Schema.optionalKey(NonNegativeInt),
    /** Host cursor for the current review thread's next/active reply page. */
    threadHostCursor: Schema.optionalKey(Schema.String),
    /** Review thread id that threadComments/threadHostCursor belong to. */
    threadId: Schema.optionalKey(Schema.String),
    includeResolved: Schema.Boolean,
  }),
]);
type ReadCursor = typeof ReadCursor.Type;

const ReadCursorJson = Schema.fromJsonString(ReadCursor);
const ListCursorsJson = Schema.fromJsonString(PullRequestListCursors);
const encodeReadCursorJson = Schema.encodeSync(ReadCursorJson);
const encodeListCursorsJson = Schema.encodeSync(ListCursorsJson);
const decodeReadCursorJson = Schema.decodeUnknownEffect(ReadCursorJson);
const decodeListCursorsJson = Schema.decodeUnknownEffect(ListCursorsJson);

const decodeCursorText = (cursor: string) =>
  Effect.fromResult(Base64Url.decodeString(cursor)).pipe(
    Effect.mapError(() => new PullRequestCursorInvalidError({})),
  );

const readCursors = {
  encode: (value: ReadCursor) => Base64Url.encode(encodeReadCursorJson(value)),
  decode: (cursor: string) =>
    decodeCursorText(cursor).pipe(
      Effect.flatMap(decodeReadCursorJson),
      Effect.mapError(() => new PullRequestCursorInvalidError({})),
    ),
};

const listCursors = {
  encode: (value: PullRequestListCursors) => Base64Url.encode(encodeListCursorsJson(value)),
  decode: (cursor: string) =>
    decodeCursorText(cursor).pipe(
      Effect.flatMap(decodeListCursorsJson),
      Effect.mapError(() => new PullRequestCursorInvalidError({})),
    ),
};

/** UTF-8 bytes of thread and comment JSON one conversation page holds. */
const CONVERSATION_PAGE_BYTES = 32_000;
const THREAD_COMMENT_PAGES = 4;
/** Bytes of patch one pull_request_read page returns. */
const DIFF_PAGE_BYTES = 32_768;
const largePatch = (patch: string) =>
  patch.length > 16_000 || Buffer.byteLength(patch) > DIFF_PAGE_BYTES;
/** Diff pages searched for review comment lines; a PR past this is too big to review by line. */
const REVIEW_DIFF_PAGES = 10;

type Conversation = NonNullable<ReadPullRequestResult["conversation"]>;
type ConversationThread = NonNullable<Conversation["reviewThreads"]>[number];
type ConversationComment = NonNullable<Conversation["comments"]>[number];

/** One list item and its separator. */
const itemBytes = (item: unknown) => Buffer.byteLength(JSON.stringify(item)) + 1;

const CUT_BODY_NOTE = "\n[Cut: this comment is longer than one page.]";

/** The item with its body cut to fit `room`, for a comment too long for a page of its own. */
function cutToRoom<Item extends { readonly body: string }>(
  item: Item,
  room: number,
  suffix = CUT_BODY_NOTE,
): Item {
  if (itemBytes(item) <= room) return item;
  const cut = (length: number): Item => ({
    ...item,
    body: item.body.slice(0, length).replace(/[\uD800-\uDBFF]$/u, "") + suffix,
  });
  let fits = 0;
  let over = item.body.length;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (itemBytes(cut(middle)) <= room) fits = middle;
    else over = middle;
  }
  return cut(fits);
}

const readCommentOf = (comment: PullRequestReviewThread["comments"][number]) => ({
  author: comment.author?.login ?? null,
  body: comment.body,
  createdAt: comment.createdAt,
});

function conversationComment(
  item: PullRequestActivity["comments"][number],
  targetKey: string,
  offset?: number,
): ConversationComment {
  const body =
    offset !== undefined
      ? item.body.slice(offset)
      : item.kind === "issue-comment" && item.author?.isBot === true
        ? shortenStatusComment(item.body)
        : item.body;
  return {
    ...readCommentOf(item),
    id: item.id,
    kind: item.kind,
    path: item.path,
    reviewState: item.reviewState,
    body,
    ...(offset === undefined && body !== item.body
      ? { fullTextCursor: readCursors.encode({ fullComment: item.id, targetKey, offset: 0 }) }
      : {}),
  };
}

const fullCommentPage = Effect.fnUntraced(function* (
  comments: PullRequestActivity["comments"],
  request: Extract<ReadCursor, { readonly fullComment: string }>,
) {
  const item = comments.find(
    (entry) => entry.kind === "issue-comment" && entry.id === request.fullComment,
  );
  if (!item || request.offset >= item.body.length)
    return yield* new PullRequestCursorInvalidError({});
  const part = cutToRoom(
    conversationComment(item, request.targetKey, request.offset),
    CONVERSATION_PAGE_BYTES,
    "",
  );
  if (!part.body.length) return yield* new PullRequestCursorInvalidError({});
  const offset = request.offset + part.body.length;
  return {
    threads: [],
    comments: [part],
    next: offset < item.body.length ? { ...request, offset } : null,
  };
});

const passes = (check: PullRequestCheck) =>
  check.placeholder !== true &&
  (check.status === "success" || check.status === "skipped" || check.status === "neutral");

function checksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  let passed = 0;
  let skipped = 0;
  let neutral = 0;
  let pending = 0;
  let incomplete = false;
  const failed: Array<string> = [];
  for (const check of checks) {
    if (check.placeholder === true) incomplete = true;
    else if (check.status === "failure" || check.status === "cancelled") failed.push(check.name);
    else if (check.status === "pending" || check.status === "action-required") pending += 1;
    else if (check.status === "success") passed += 1;
    else if (check.status === "skipped") skipped += 1;
    else if (check.status === "neutral") neutral += 1;
  }
  return {
    passed,
    pending,
    failed,
    ...(skipped ? { skipped } : {}),
    ...(neutral ? { neutral } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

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

const isPushHooksUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);

const PUSH_HOOKS_DECLINED =
  "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.";
const PUSH_HOOKS_UNCONFIRMED =
  "Hobotnica has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
const PUSH_HOOKS_KEPT_CHANGING =
  "This repository's push hooks kept changing while approval was asked. Nothing was pushed.";
const PUSH_HOOKS_SKIPPED =
  "The repository's push hooks were not run, because this client cannot ask a person to approve them.";

// Each request is followed by one push, so the last approval is tried too.
const PUSH_HOOKS_MAX_REQUESTS = 3;

/**
 * A request's state: the digest it asks about and which request of its call this is. A client
 * asked by a call's answer sends it back with the reply, so the count goes on where it stopped.
 * A client that sends back another count changes only how often its person is asked.
 */
const pushHooksRequestState = (hooks: GitManager.GitPushHooksUnapprovedError, request: number) =>
  `${pushHooksApprovalKey(hooks).join(" ")} ${request}`;
const pushHooksRequestOf = (state: string) => {
  const match = /^(.+) ([1-9]\d*)$/.exec(state);
  return match === null ? undefined : { digest: match[1]!, request: Number(match[2]) };
};

/**
 * What one approval is given for, and so what a client that remembers approvals remembers it by:
 * the contents of the named files. The request's state carries these whole and its text the
 * start of each, so edited files read differently and are asked about again.
 */
const pushHooksApprovalKey = (hooks: GitManager.GitPushHooksUnapprovedError) => [hooks.digest];

/** The branch and hooks one approval names, for a client that shows them as details. */
const pushHooksNamed = (
  cwd: string,
  hooks: GitManager.GitPushHooksUnapprovedError,
): ProviderApprovalPushHooks => ({
  branch: hooks.branch,
  // Hooks kept in the checkout read as the person knows them, such as `.husky/pre-push`.
  files: hooks.files.map((file) =>
    file.startsWith(cwd) && /^[\\/]/.test(file.slice(cwd.length))
      ? file.slice(cwd.length + 1)
      : file,
  ),
  commands: hooks.commands,
});

/** What the person approves: the push, the hooks named, and the start of the approval's key. */
const pushHooksQuestion = (
  { branch, files, commands: configured }: ProviderApprovalPushHooks,
  hooks: GitManager.GitPushHooksUnapprovedError,
) => {
  const list = (one: string, many: string, items: ReadonlyArray<string>) =>
    items.length === 0
      ? []
      : items.length === 1
        ? [`${one} ${items[0]}`]
        : [`${many} ${items.slice(0, -1).join(", ")} and ${items.at(-1)}`];
  // A command is quoted whole on one line, so it cannot read as part of the question.
  const commands = configured.map(({ name, command }) => `${name} (${JSON.stringify(command)})`);
  const named = [
    ...list("hook file", "hook files", files),
    ...list("configured hook", "configured hooks", commands),
  ].join(" and its ");
  const key = pushHooksApprovalKey(hooks)
    .map((part) => part.slice(0, 8))
    .join(" ");
  return `Push ${branch} and run this repository's ${named} (contents ${key})?`;
};

type PullRequestTools = typeof PullRequestsToolkit.tools;

type ToolOperation<Name extends keyof PullRequestTools> = (
  params: Tool.Parameters<PullRequestTools[Name]>,
) => Effect.Effect<
  Tool.Success<PullRequestTools[Name]>,
  Tool.Failure<PullRequestTools[Name]>,
  McpInvocationContext.McpInvocationContext
>;

/** The pull request tools' work; their handlers only declare each tool's access. */
// @effect-diagnostics-next-line leakingRequirements:off -- each call reads its own MCP invocation, as a handler would.
export class PullRequestMcpService extends Context.Service<
  PullRequestMcpService,
  {
    readonly link: ToolOperation<"link_pull_request">;
    readonly unlink: ToolOperation<"unlink_pull_request">;
    readonly listThread: ToolOperation<"list_thread_pull_requests">;
    readonly watch: ToolOperation<"watch_pull_request">;
    readonly read: ToolOperation<"pull_request_read">;
    readonly list: ToolOperation<"pull_request_list">;
    readonly create: ToolOperation<"pull_request_create">;
    readonly update: ToolOperation<"pull_request_update">;
    readonly respond: ToolOperation<"pull_request_respond">;
    readonly review: ToolOperation<"pull_request_review">;
    readonly merge: ToolOperation<"pull_request_merge">;
    readonly ciLogs: ToolOperation<"ci_logs">;
    readonly ciRerun: ToolOperation<"ci_rerun">;
  }
>()("hobotnica/mcp/PullRequestMcpService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const watches = yield* PullRequestWatchService.PullRequestWatchService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const git = yield* GitManager.GitManager;
  const config = yield* Effect.serviceOption(ServerConfig);
  const patches = Option.isSome(config) ? yield* makePatchFiles(config.value.stateDir) : undefined;
  const savePatch = Effect.fn("PullRequestMcpService.savePatch")(
    function* (digest: string, bytes: Uint8Array) {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (
        patches === undefined ||
        scope.thread === undefined ||
        scope.workspaceAccess === "read_only" ||
        scope.client !== undefined
      )
        return undefined;
      // The host read can outlast a change of modes. Check again before creating a local file.
      const live = yield* engine.getThreadShell(scope.thread.threadId);
      if (
        !live ||
        live.deletedAt !== null ||
        live.archivedAt !== null ||
        TaskFolders.projectCommandsForAgent(live.linkOrigin, live) !== "permitted"
      )
        return undefined;
      return yield* patches.save(digest, bytes);
    },
    Effect.orElseSucceed(() => undefined),
  );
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
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new Failure({ cause })),
    );
    const siblings = yield* callerSiblings(scope, threadId);
    if (
      Option.isNone(thread) ||
      thread.value.deletedAt !== null ||
      (yield* siblings.isSibling(thread.value))
    ) {
      return yield* targetNotFound(
        engine,
        scope,
        siblings,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    return thread.value;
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

  const forgeFailure = (error: { readonly message: string }) =>
    new PullRequestForgeError({ detail: error.message, cause: error });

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

  const conversationPage = Effect.fn("PullRequestsToolkit.conversationPage")(function* (
    ref: PullRequestRef,
    activity: PullRequestActivity,
    targetKey: string,
    start: {
      readonly threads: number | null;
      readonly comments: number | null;
      readonly threadComments?: number;
      readonly threadHostCursor?: string;
      readonly threadId?: string;
    },
    includeResolved: boolean,
  ) {
    // Offsets index the unfiltered lists, whose order resolving a thread does not change.
    const { reviewThreads, comments } = activity;
    const pageThreads: Array<ConversationThread> = [];
    const pageComments: Array<ConversationComment> = [];
    let room = CONVERSATION_PAGE_BYTES;
    let thread = start.threads === null ? null : Math.min(start.threads, reviewThreads.length);
    let threadComments = start.threadComments ?? 0;
    let threadHostCursor = start.threadHostCursor;
    let threadId = start.threadId;
    let comment = start.comments === null ? null : Math.min(start.comments, comments.length);
    // Review threads come first: they hold the feedback an agent acts on.
    while (thread !== null && thread < reviewThreads.length) {
      const next = reviewThreads[thread]!;
      if (threadId !== undefined && threadId !== next.id) {
        threadComments = 0;
        threadHostCursor = undefined;
        threadId = undefined;
      }
      const continuingThisThread = threadComments > 0 || threadHostCursor !== undefined;
      // A thread an earlier page began is finished even when it was resolved since.
      if (includeResolved || !next.isResolved || continuingThisThread) {
        const pageIsEmpty = pageThreads.length === 0;
        // Start a multi-page thread fresh on its own page so we never split it onto a partial tail.
        if (!pageIsEmpty && !continuingThisThread && next.nextCommentsCursor !== undefined) break;
        const entry = {
          id: next.id,
          path: next.path,
          line: next.line,
          isResolved: next.isResolved,
          isOutdated: next.isOutdated,
          moreComments: false,
        };
        const shown: Array<ConversationThread["comments"][number]> = [];
        let left = room - itemBytes({ ...entry, comments: [] });
        let currentHostCursor: string | undefined = threadHostCursor;
        let offsetInBatch = threadComments;
        let hostPagesFetched = 0;
        let remainingInCurrentBatch = false;
        let hasMoreHostPages = false;
        let hitRoomLimit = false;
        let deferredFirstHostFetch = false;

        if (currentHostCursor === undefined) {
          const unreadInitial = next.comments.slice(offsetInBatch);
          let consumed = 0;
          for (const item of unreadInitial) {
            const read = readCommentOf(item);
            const fitted = pageIsEmpty && shown.length === 0 ? cutToRoom(read, left) : read;
            const bytes = itemBytes(fitted);
            if (bytes > left) {
              hitRoomLimit = true;
              break;
            }
            shown.push(fitted);
            left -= bytes;
            consumed += 1;
          }
          if (consumed < unreadInitial.length) {
            offsetInBatch += consumed;
            remainingInCurrentBatch = true;
            hasMoreHostPages = next.nextCommentsCursor !== undefined;
          } else if (next.nextCommentsCursor !== undefined) {
            currentHostCursor = next.nextCommentsCursor;
            offsetInBatch = 0;
            hasMoreHostPages = true;
            // A thread's first page shows what the PR read already holds; later pages ask the host.
            if (!continuingThisThread && next.comments.length > 0) {
              deferredFirstHostFetch = true;
            }
          }
        }

        if (
          !remainingInCurrentBatch &&
          !deferredFirstHostFetch &&
          currentHostCursor !== undefined
        ) {
          while (currentHostCursor !== undefined && hostPagesFetched < THREAD_COMMENT_PAGES) {
            const hostCursor: string = currentHostCursor;
            const read = yield* pullRequests
              .threadComments({ ...ref, threadId: next.id, cursor: hostCursor })
              .pipe(Effect.mapError(forgeFailure));
            hostPagesFetched += 1;
            const unread = read.comments.slice(offsetInBatch);
            let consumed = 0;
            for (const item of unread) {
              const formatted = readCommentOf(item);
              const fitted =
                pageIsEmpty && shown.length === 0 ? cutToRoom(formatted, left) : formatted;
              const bytes = itemBytes(fitted);
              if (bytes > left) {
                hitRoomLimit = true;
                break;
              }
              shown.push(fitted);
              left -= bytes;
              consumed += 1;
            }
            if (consumed < unread.length) {
              offsetInBatch += consumed;
              remainingInCurrentBatch = true;
              hasMoreHostPages = read.nextCursor !== null && read.nextCursor !== undefined;
              break;
            }
            currentHostCursor = read.nextCursor ?? undefined;
            offsetInBatch = 0;
            hasMoreHostPages = currentHostCursor !== undefined;
          }
        }

        const moreForThread = remainingInCurrentBatch || hasMoreHostPages;
        const whole = !remainingInCurrentBatch && !hitRoomLimit && !deferredFirstHostFetch;
        // Only a thread longer than a page is split; another starts on the next page.
        if (!pageIsEmpty && (!whole || left < 0)) break;
        pageThreads.push({
          ...entry,
          comments: shown,
          moreComments: moreForThread,
        });
        room = left;
        if (moreForThread) {
          threadComments = offsetInBatch;
          threadHostCursor = currentHostCursor;
          threadId = next.id;
          break;
        }
      }
      thread += 1;
      threadComments = 0;
      threadHostCursor = undefined;
      threadId = undefined;
    }
    const threadsDone = thread === null || thread === reviewThreads.length;
    const commentsEnd = threadsDone ? comments.length : 0;
    while (comment !== null && comment < commentsEnd) {
      const read = conversationComment(comments[comment]!, targetKey);
      const pageIsEmpty = pageThreads.length + pageComments.length === 0;
      const fitted = pageIsEmpty ? cutToRoom(read, room) : read;
      const bytes = itemBytes(fitted);
      if (bytes > room) break;
      pageComments.push(fitted);
      room -= bytes;
      comment += 1;
    }
    const done = threadsDone && (comment === null || comment === comments.length);
    return {
      threads: pageThreads,
      comments: pageComments,
      next: done
        ? null
        : {
            targetKey,
            threads: thread,
            comments: comment,
            ...(threadComments > 0 ? { threadComments } : {}),
            ...(threadHostCursor !== undefined ? { threadHostCursor } : {}),
            ...(threadId !== undefined ? { threadId } : {}),
            includeResolved,
          },
    };
  });

  const readSections = Effect.fn("PullRequestsToolkit.readSections")(function* (
    ref: PullRequestRef,
    cwd: string,
    sections: ReadonlyArray<PullRequestReadSection>,
    includeResolved: boolean,
    cursor: ReadCursor | undefined,
    requestedPath: string | undefined,
    includePassingChecks: boolean,
  ) {
    const wants = (section: PullRequestReadSection) => sections.includes(section);
    const diffCursor = cursor !== undefined && "diff" in cursor ? cursor.diff : undefined;
    const path = requestedPath ?? diffCursor?.diffPath ?? null;
    const sourcePage = diffCursor?.sourcePageCursor ?? null;
    const targetKey = threadPullRequestKeyOf({
      host: ref.host ?? "",
      repository: ref.repository,
      number: ref.number,
    });
    const full = cursor !== undefined && "fullComment" in cursor ? cursor : undefined;
    const conversationCursor =
      cursor !== undefined && !("diff" in cursor) && !("fullComment" in cursor)
        ? cursor
        : undefined;
    if (
      (diffCursor !== undefined && diffCursor.targetKey !== targetKey) ||
      (full !== undefined && full.targetKey !== targetKey) ||
      (conversationCursor !== undefined && conversationCursor.targetKey !== targetKey)
    ) {
      return yield* new PullRequestCursorInvalidError({});
    }
    const wantsDiff = wants("diff") || wants("files");
    const readFreshDetail = () =>
      pullRequests.detail({ ...ref, allowStale: false }, { bypassCache: wantsDiff });
    // A local push can invalidate the entire PR. Read activity only after checking the head.
    const beforeDetail = yield* (
      wantsDiff ? readFreshDetail() : git.pullRequestDetail({ cwd, reference: ref })
    ).pipe(Effect.mapError(forgeFailure));
    if (
      diffCursor !== undefined &&
      (diffCursor.headSha !== (beforeDetail.headSha ?? null) ||
        diffCursor.baseBranch !== beforeDetail.baseBranch ||
        diffCursor.baseSha !== (beforeDetail.baseSha ?? null) ||
        diffCursor.diffPath !== path)
    ) {
      return yield* new PullRequestCursorInvalidError({});
    }
    // Pinned to the revision just read, so later pages of this diff reuse the same raw patch.
    // A host that does not name both commits gives nothing to pin to, so that diff is read fresh.
    const pinnedHead = beforeDetail.headSha;
    const pinnedBase = beforeDetail.baseSha;
    const diff = wantsDiff
      ? yield* pullRequests
          .diff({
            ...ref,
            ...(pinnedHead == null || pinnedBase == null
              ? {}
              : { revision: { headSha: pinnedHead, baseSha: pinnedBase } }),
            ...(path === null ? {} : { path }),
            ...(sourcePage === null ? {} : { cursor: sourcePage }),
          })
          .pipe(Effect.asSome, Effect.mapError(forgeFailure))
      : Option.none();
    // A push between the detail and the first diff read would file the new patch under the old
    // revision, so a diff that hands out a cursor is checked against a second detail read.
    const needsPostDiffRevisionCheck =
      Option.isSome(diff) &&
      ((diffCursor !== undefined && diffCursor.sliceFingerprint === null) ||
        (diffCursor === undefined &&
          (diff.value.nextCursor !== null || (wants("diff") && largePatch(diff.value.patch)))));
    const detail = needsPostDiffRevisionCheck
      ? yield* readFreshDetail().pipe(Effect.mapError(forgeFailure))
      : beforeDetail;
    if (
      needsPostDiffRevisionCheck &&
      ((detail.headSha ?? null) !== (beforeDetail.headSha ?? null) ||
        detail.baseBranch !== beforeDetail.baseBranch ||
        (detail.baseSha ?? null) !== (beforeDetail.baseSha ?? null))
    ) {
      yield* pullRequests.invalidate({ reference: ref });
      return yield* new PullRequestCursorInvalidError({});
    }
    const wantsThreads = wants("threads");
    const wantsComments = wants("comments");
    const activity =
      wantsThreads || wantsComments
        ? yield* pullRequests.activity(ref).pipe(Effect.mapError(forgeFailure))
        : null;
    const page =
      activity === null
        ? undefined
        : full !== undefined
          ? yield* fullCommentPage(activity.comments, full)
          : yield* conversationPage(
              ref,
              activity,
              targetKey,
              cursor !== undefined && "threads" in cursor
                ? cursor
                : { threads: wantsThreads ? 0 : null, comments: wantsComments ? 0 : null },
              includeResolved,
            );
    const headSha = detail.headSha ?? null;
    const baseSha = detail.baseSha ?? null;
    let pageDiff: ReadPullRequestResult["diff"];
    let files: ReadPullRequestResult["files"];
    if (Option.isSome(diff)) {
      const source = diff.value;
      const sourceKind =
        source.sourceKind ?? (path !== null ? "path" : sourcePage !== null ? "filesPage" : "whole");
      const offset = diffCursor?.byteOffset ?? 0;
      const bytes = Buffer.from(source.patch);
      const sliceFingerprint = fingerprintDiff(
        [
          ref.host,
          ref.repository,
          ref.number,
          headSha,
          baseSha,
          sourceKind,
          source.sourcePageCursor ?? sourcePage,
          path,
          source.nextCursor,
          source.truncated,
        ],
        bytes,
      );
      if (
        diffCursor !== undefined &&
        (diffCursor.headSha !== headSha ||
          diffCursor.baseBranch !== detail.baseBranch ||
          diffCursor.baseSha !== baseSha ||
          diffCursor.diffPath !== path ||
          offset > bytes.length ||
          (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) ||
          diffCursor.sourceKind !== sourceKind ||
          (diffCursor.sliceFingerprint === null
            ? offset !== 0
            : diffCursor.sliceFingerprint !== sliceFingerprint))
      )
        return yield* new PullRequestCursorInvalidError({});
      const patchFile =
        offset === 0 && wants("diff") && largePatch(source.patch)
          ? yield* savePatch(sliceFingerprint, bytes)
          : undefined;
      const patch =
        patchFile !== undefined || !wants("diff")
          ? undefined
          : new TextDecoder("utf-8", { ignoreBOM: true }).decode(
              bytes.subarray(offset, offset + DIFF_PAGE_BYTES),
              { stream: true },
            );
      const nextOffset = patch === undefined ? bytes.length : offset + Buffer.byteLength(patch);
      const cursorScope = {
        targetKey,
        headSha,
        baseBranch: detail.baseBranch,
        baseSha,
        diffPath: path,
        includeDiff: wants("diff"),
        includeFiles: wants("files"),
      };
      const next =
        nextOffset < bytes.length
          ? {
              sourceKind,
              sourcePageCursor: source.sourcePageCursor ?? sourcePage,
              byteOffset: nextOffset,
              sliceFingerprint,
              ...cursorScope,
            }
          : source.nextCursor === null
            ? null
            : {
                sourceKind: "filesPage" as const,
                sourcePageCursor: source.nextCursor,
                byteOffset: 0,
                sliceFingerprint: null,
                ...cursorScope,
              };
      const nextCursor = next === null ? null : readCursors.encode({ diff: next });
      pageDiff = {
        ...(patchFile === undefined ? { patch: patch ?? "" } : { patchFile }),
        truncated: source.truncated,
        diffCursor: nextCursor,
        nextCursor,
      };
      if (offset === 0 && (wants("files") || patchFile !== undefined))
        files = patchFiles(source.patch, source.omittedFileStats);
    }
    const header = {
      title: detail.title,
      state: detail.state,
      isDraft: detail.isDraft,
      ...(detail.visibility === undefined ? {} : { visibility: detail.visibility }),
      author: detail.author?.login ?? null,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      mergeability: detail.mergeability,
      behindBy: detail.behindBy ?? null,
      autoMergeEnabled: detail.autoMergeEnabled ?? null,
      checks: checksSummary(detail.checks),
      reviewDecision: detail.reviewDecision ?? null,
      reviewers: detail.reviewers.map((reviewer) => reviewer.login),
      labels: detail.labels.map((label) => label.name),
      changedFiles: detail.changedFiles,
      additions: detail.additions,
      deletions: detail.deletions,
      rebaseRequired: detail.rebaseRequired ?? null,
      mergeCapabilities: detail.mergeCapabilities,
      ...(detail.mergeQueueRemoval === undefined
        ? {}
        : { mergeQueueRemoval: detail.mergeQueueRemoval }),
      workflowApprovalsRequired: detail.workflowApprovalsRequired ?? null,
      mergedAt: detail.mergedAt,
      mergeCommitSha: detail.mergeCommitSha ?? null,
      unresolvedThreads:
        activity?.reviewThreads.filter((thread) => !thread.isResolved).length ?? null,
      ...(activity?.reviewThreadsTruncated === true
        ? { unresolvedThreadsTruncated: true as const }
        : {}),
    };
    const result: Omit<ReadPullRequestResult, "host" | "repository" | "number" | "url"> = {
      // A continuation carries on one section of a read whose header it already returned.
      ...(cursor === undefined ? header : {}),
      headSha: detail.headSha ?? null,
      ...(wants("body") ? { body: detail.body } : {}),
      ...(wants("checks")
        ? {
            checkRuns: includePassingChecks
              ? detail.checks
              : detail.checks.filter((check) => !passes(check)),
          }
        : {}),
      ...(page !== undefined && activity !== null
        ? {
            conversation: {
              ...(wantsThreads ? { reviewThreads: page.threads } : {}),
              ...(wantsComments ? { comments: page.comments } : {}),
              truncated:
                (wantsComments && activity.commentsTruncated) ||
                (wantsThreads && activity.reviewThreadsTruncated === true),
              nextCursor: page.next === null ? null : readCursors.encode(page.next),
            },
          }
        : {}),
      ...(pageDiff === undefined ? {} : { diff: pageDiff }),
      ...(files === undefined ? {} : { files }),
    };
    return result;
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
    urls: NonNullable<
      (typeof PullRequestsToolkit.tools.link_pull_request.parametersSchema.Type)["urls"]
    >,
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
    states: NonNullable<
      (typeof PullRequestsToolkit.tools.unlink_pull_request.parametersSchema.Type)["states"]
    >,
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
      const create = (
        pushHooks?: Parameters<
          GitManager.GitManager["Service"]["createPullRequest"]
        >[0]["pushHooks"],
      ) =>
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
      let hooksSkipped = false;
      const createOnceApproved = Effect.gen(function* () {
        // A client asked by the last call's answer is back with the reply. It is read before
        // any push: a decline pushes nothing, whatever the hooks are by now.
        const reply = yield* McpClientInput.answered("push-hooks");
        if (reply !== undefined && reply.answer !== "accepted") {
          return yield* new PullRequestForgeError({
            detail: reply.answer === "declined" ? PUSH_HOOKS_DECLINED : PUSH_HOOKS_UNCONFIRMED,
          });
        }
        const approved = reply === undefined ? undefined : pushHooksRequestOf(reply.state);
        let approvedDigest: string | null = approved?.digest ?? null;
        // A hook edited while the person reads the question is asked about again; the limit
        // bounds one that keeps changing.
        for (let requests = approved?.request ?? 0; ; requests++) {
          const outcome:
            | GitManager.GitCreatePullRequestResult
            | GitManager.GitPushHooksUnapprovedError = yield* create({ approvedDigest }).pipe(
            Effect.catchTags({
              GitPushHooksUnapprovedError: (unapproved) => Effect.succeed(unapproved),
            }),
          );
          if (!isPushHooksUnapproved(outcome)) return outcome;
          if (requests >= PUSH_HOOKS_MAX_REQUESTS) {
            return yield* new PullRequestForgeError({ detail: PUSH_HOOKS_KEPT_CHANGING });
          }
          const pushHooks = pushHooksNamed(cwd, outcome);
          const answer = yield* McpClientInput.askApproval({
            key: "push-hooks",
            state: pushHooksRequestState(outcome, requests + 1),
            message: pushHooksQuestion(pushHooks, outcome),
            pushHooks,
          });
          if (answer === "accepted") {
            approvedDigest = outcome.digest;
            continue;
          }
          if (answer === "unavailable") {
            hooksSkipped = true;
            return yield* create("off").pipe(
              Effect.catchTags({ GitPushHooksUnapprovedError: forgeFailure }),
            );
          }
          return yield* new PullRequestForgeError({
            detail:
              answer === "declined"
                ? PUSH_HOOKS_DECLINED
                : answer === "unconfirmed"
                  ? PUSH_HOOKS_UNCONFIRMED
                  : // Never read: the question is this call's answer.
                    "Waiting for approval.",
          });
        }
      });
      const created = yield* fullAccess
        ? create().pipe(Effect.catchTags({ GitPushHooksUnapprovedError: forgeFailure }))
        : createOnceApproved;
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

import {
  NonNegativeInt,
  type PullRequestActivity,
  type PullRequestCheck,
  PullRequestListCursors,
  type PullRequestRef,
  type PullRequestReviewThread,
} from "@hobotnica/contracts";
// @effect-diagnostics nodeBuiltinImport:off -- fingerprints bind opaque cursors to the exact diff slice.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { makePatchFiles, patchFiles } from "../../pullRequest/PullRequestPatchFiles.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { threadPullRequestKeyOf } from "../../sourceControl/threadPullRequests.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import {
  forgeFailure,
  PullRequestCursorInvalidError,
  type PullRequestReadSection,
  type ReadPullRequestResult,
} from "./errors.ts";
import { shortenStatusComment } from "./shortenStatusComment.ts";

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

export const readCursors = {
  encode: (value: ReadCursor) => Base64Url.encode(encodeReadCursorJson(value)),
  decode: (cursor: string) =>
    decodeCursorText(cursor).pipe(
      Effect.flatMap(decodeReadCursorJson),
      Effect.mapError(() => new PullRequestCursorInvalidError({})),
    ),
};

export const listCursors = {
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

/** Reads the sections a call asks for, one page at a time. */
export const makeReadSections = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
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

  return Effect.fn("PullRequestsToolkit.readSections")(function* (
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
});

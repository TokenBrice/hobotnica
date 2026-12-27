import {
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PositiveInt,
  PullRequestCheck,
  PullRequestCheckAnnotation,
  PullRequestDetail,
  PullRequestCommentKind,
  PullRequestChecksState,
  PullRequestInvolvement,
  PullRequestListState,
  PullRequestMergeability,
  PullRequestMergeMethod,
  PullRequestReviewVerdict,
  PullRequestReviewDecision,
  PullRequestState,
  PullRequestUnavailableError,
  PullRequestVisibility,
  PullRequestWatchUntil,
  ThreadPullRequestLinkSource,
  TrimmedNonEmptyString,
  ThreadId,
} from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import {
  PullRequestUrlInvalidError,
  PullRequestTargetIncompleteError,
  PullRequestBranchHasNoneError,
  PullRequestHostRequiredError,
  PullRequestUrlUnavailableError,
  PullRequestRepositoryInvalidError,
  PullRequestDefaultRepositoryUnavailableError,
} from "../../../pullRequest/pullRequestTarget.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
  ProjectService.ProjectService,
];

/** These tools take no threadId: they read the calling thread's project and branch. */
const hiddenWithoutThreadForge = McpInvocationContext.allEnabled(
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenWithoutForge,
);

const forgeDependencies = [...dependencies, PullRequestService.PullRequestService];

const watchDependencies = [...dependencies, PullRequestWatchService.PullRequestWatchService];

export const PullRequestTargetInput = Schema.Struct({
  threadId: Schema.optional(
    ThreadId.annotate({
      description: "Default: thread.",
    }),
  ),
  url: Schema.optional(TrimmedNonEmptyString),
  repository: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "With number.",
    }),
  ),
  number: Schema.optional(
    PositiveInt.annotate({
      description: "PR number. Alone: this project's repository.",
    }),
  ),
  host: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Default: project host.",
    }),
  ),
});
export type PullRequestTargetInput = typeof PullRequestTargetInput.Type;

export class PullRequestThreadRequiredError extends Schema.TaggedError<PullRequestThreadRequiredError>()(
  "PullRequestThreadRequiredError",
  {},
) {
  override get message(): string {
    return "Pass threadId: this MCP client is not running inside a Hobotnica thread.";
  }
}

export class PullRequestLinkFailedError extends Schema.TaggedError<PullRequestLinkFailedError>()(
  "PullRequestLinkFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not link the pull request.";
  }
}

export class PullRequestUnlinkFailedError extends Schema.TaggedError<PullRequestUnlinkFailedError>()(
  "PullRequestUnlinkFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not unlink the pull request.";
  }
}

export class PullRequestListFailedError extends Schema.TaggedError<PullRequestListFailedError>()(
  "PullRequestListFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not list the pull request.";
  }
}

export class PullRequestProjectNotFoundError extends Schema.TaggedError<PullRequestProjectNotFoundError>()(
  "PullRequestProjectNotFoundError",
  { repository: Schema.String },
) {
  override get message(): string {
    return `No project in this environment is a checkout of ${this.repository}, so its pull requests cannot be read here. Add one with hobotnica_project_create.`;
  }
}

export class PullRequestGuideFailedError extends Schema.TaggedError<PullRequestGuideFailedError>()(
  "PullRequestGuideFailedError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export class PullRequestForgeError extends Schema.TaggedError<PullRequestForgeError>()(
  "PullRequestForgeError",
  { detail: Schema.optional(Schema.String), cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail ?? "Could not read this thread's project.";
  }
}

export class PullRequestCursorInvalidError extends Schema.TaggedError<PullRequestCursorInvalidError>()(
  "PullRequestCursorInvalidError",
  {},
) {
  override get message(): string {
    return "This cursor is not from this tool. Pass a nextCursor from its last result.";
  }
}

export class PullRequestNothingToDoError extends Schema.TaggedError<PullRequestNothingToDoError>()(
  "PullRequestNothingToDoError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const PullRequestToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  PullRequestUrlInvalidError,
  PullRequestTargetIncompleteError,
  PullRequestHostRequiredError,
  PullRequestUrlUnavailableError,
  PullRequestRepositoryInvalidError,
  PullRequestDefaultRepositoryUnavailableError,
  PullRequestThreadRequiredError,
  PullRequestLinkFailedError,
  PullRequestUnlinkFailedError,
  PullRequestListFailedError,
  PullRequestWatchService.PullRequestWatchFailedError,
  PullRequestUnavailableError,
  PullRequestWatchService.PullRequestWatchFromSubagentError,
  PullRequestProjectNotFoundError,
  PullRequestGuideFailedError,
  PullRequestForgeError,
  PullRequestBranchHasNoneError,
  PullRequestNothingToDoError,
  PullRequestCursorInvalidError,
]);
export type PullRequestToolError = typeof PullRequestToolError.Type;

const PullRequestIdentity = {
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  url: Schema.String,
};

/** A delegated child's report is how its parent learns the PR, so the link result asks for it. */
export const CHILD_PULL_REQUEST_REPORT_NEXT =
  "End your reply with: PR <full URL>, head <SHA>, checks and reviews <state>.";

export const NO_WATCH_ARMED_NEXT =
  'This call armed no watch: pass watch: "checks", or call watch_pull_request, to be woken when CI finishes.';

export const LinkPullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  alreadyLinked: Schema.Boolean,
  next: Schema.optional(Schema.String),
});
export type LinkPullRequestResult = typeof LinkPullRequestResult.Type;

const PullRequestNumbersByRepository = Schema.Array(
  Schema.Struct({
    host: Schema.String,
    repository: Schema.String,
    numbers: Schema.Array(Schema.Int),
  }),
);

export const LinkPullRequestsResult = Schema.Struct({
  linked: PullRequestNumbersByRepository,
  alreadyLinked: PullRequestNumbersByRepository,
  linkedCount: Schema.Int,
  invalidUrls: Schema.optional(Schema.Array(Schema.String)),
  next: Schema.optional(Schema.String),
});
export type LinkPullRequestsResult = typeof LinkPullRequestsResult.Type;

export const UnlinkPullRequestResult = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  wasLinked: Schema.Boolean,
});
export type UnlinkPullRequestResult = typeof UnlinkPullRequestResult.Type;

export const UnlinkPullRequestsResult = Schema.Struct({
  unlinked: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      repository: Schema.String,
      state: PullRequestState,
      numbers: Schema.Array(Schema.Int),
    }),
  ),
  unlinkedCount: Schema.Int,
  remaining: Schema.Int,
});
export type UnlinkPullRequestsResult = typeof UnlinkPullRequestsResult.Type;

export const WatchPullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  watching: Schema.Boolean,
  wasWatching: Schema.Boolean,
  state: Schema.optional(
    Schema.Literals(["merged", "closed"]).annotate({
      description: "The PR already ended, so nothing was watched.",
    }),
  ),
  checksState: Schema.optional(PullRequestChecksState),
  next: Schema.optional(Schema.String),
});
export type WatchPullRequestResult = typeof WatchPullRequestResult.Type;

export const alreadyEndedWatchNext = (state: "merged" | "closed") =>
  `This PR is already ${state}, so there is nothing to watch. Report that and end your turn.`;

export const CHECKS_ALREADY_PASSED_WATCH_NEXT =
  "Checks already pass on this head, so no wake will come for them. Act on that now; the watch still wakes you on later changes.";

export const ThreadPullRequestEntry = Schema.Struct({
  ...PullRequestIdentity,
  source: ThreadPullRequestLinkSource,
  watching: Schema.Boolean,
  state: Schema.NullOr(PullRequestState),
  title: Schema.NullOr(Schema.String),
  headBranch: Schema.NullOr(Schema.String),
  baseBranch: Schema.NullOr(Schema.String),
  isDraft: Schema.NullOr(Schema.Boolean),
  stack: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["native", "derived"]),
      /** 1-based layer from the bottom; siblings share a layer. */
      position: Schema.Int,
      size: Schema.Int,
    }),
  ),
});
export type ThreadPullRequestEntry = typeof ThreadPullRequestEntry.Type;

export const ListThreadPullRequestsResult = Schema.Struct({
  pullRequests: Schema.Array(ThreadPullRequestEntry),
  chains: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["native", "derived"]),
      /** Bottom to top; each pull request comes before the ones built on it. */
      numbers: Schema.Array(Schema.Int),
    }),
  ),
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: Schema.NullOr(Schema.String),
});
export type ListThreadPullRequestsResult = typeof ListThreadPullRequestsResult.Type;

const LinkPullRequestTool = Tool.make("link_pull_request", {
  description:
    "Link PRs by url, number, repository/number, or urls. Settles the thread on merge. Batch returns groups and invalidUrls.",
  parameters: Schema.Struct({
    ...PullRequestTargetInput.fields,
    urls: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1))),
  }),
  success: Schema.Union([LinkPullRequestResult, LinkPullRequestsResult]),
  failure: PullRequestToolError,
  dependencies,
})
  .annotate(Tool.Title, "Link pull request to thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const UnlinkPullRequestTool = Tool.make("unlink_pull_request", {
  description:
    "Unlink PRs by url, number, repository/number, urls, or last known states. Unknown states stay linked.",
  parameters: Schema.Struct({
    ...PullRequestTargetInput.fields,
    urls: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1))),
    states: Schema.optional(Schema.Array(PullRequestState).check(Schema.isMinLength(1))),
  }),
  success: Schema.Union([
    UnlinkPullRequestResult,
    UnlinkPullRequestsResult,
    Schema.Struct({ unlinked: Schema.Array(UnlinkPullRequestResult) }),
  ]),
  failure: PullRequestToolError,
  dependencies,
})
  .annotate(Tool.Title, "Unlink pull request from thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ListThreadPullRequestsTool = Tool.make("list_thread_pull_requests", {
  description:
    "List linked PRs with last known state and bottom-up stack order. Not an end-of-work check.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Default: thread." })),
    states: Schema.optional(Schema.Array(PullRequestState)),
    cursor: Schema.optional(Schema.String),
  }),
  success: ListThreadPullRequestsResult,
  failure: PullRequestToolError,
  dependencies,
})
  .annotate(Tool.Title, "List thread pull requests")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const WatchPullRequestInput = Schema.Struct({
  ...PullRequestTargetInput.fields,
  action: Schema.optional(Schema.Literals(["watch", "unwatch"])),
  until: Schema.optional(
    PullRequestWatchUntil.annotate({
      description: "Default checks. Omit to keep.",
    }),
  ),
});

const WatchPullRequestTool = Tool.make("watch_pull_request", {
  description:
    "Watch an open PR for checks, reviews, conflicts, or merge/close. Handle old comments first. Follow next. Unwatch keeps the link.",
  parameters: WatchPullRequestInput,
  success: WatchPullRequestResult,
  failure: PullRequestToolError,
  dependencies: watchDependencies,
})
  .annotate(Tool.Title, "Watch pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const ThreadPullRequestInput = Schema.Struct({
  url: Schema.optionalKey(TrimmedNonEmptyString),
  number: Schema.optional(PositiveInt.annotate({ description: "Default: branch PR." })),
  repository: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadPullRequestInput = typeof ThreadPullRequestInput.Type;

export const PullRequestReadSection = Schema.Literals([
  "body",
  "checks",
  "threads",
  "comments",
  "diff",
  "files",
]);
export type PullRequestReadSection = typeof PullRequestReadSection.Type;

const ReadComment = Schema.Struct({
  author: Schema.NullOr(Schema.String),
  body: Schema.String,
  createdAt: Schema.String,
});

/** Omitted on continuation pages (`cursor`/`diffCursor`), which carry only `headSha` and the paged section. */
const PullRequestReadHeader = {
  title: Schema.String,
  state: PullRequestState,
  isDraft: Schema.Boolean,
  author: Schema.NullOr(Schema.String),
  headBranch: Schema.String,
  baseBranch: Schema.String,
  mergeability: PullRequestMergeability,
  behindBy: Schema.NullOr(Schema.Int),
  autoMergeEnabled: Schema.NullOr(Schema.Boolean),
  checks: Schema.Struct({
    passed: Schema.Int,
    skipped: Schema.optionalKey(Schema.Int),
    neutral: Schema.optionalKey(Schema.Int),
    pending: Schema.Int,
    failed: Schema.Array(Schema.String),
    incomplete: Schema.optional(Schema.Literal(true)).annotate({
      description: "Some checks are unavailable.",
    }),
  }),
  reviewDecision: Schema.NullOr(PullRequestReviewDecision),
  reviewers: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  changedFiles: PullRequestDetail.fields.changedFiles,
  additions: PullRequestDetail.fields.additions,
  deletions: PullRequestDetail.fields.deletions,
  rebaseRequired: Schema.NullOr(Schema.Boolean),
  mergeCapabilities: PullRequestDetail.fields.mergeCapabilities,
  workflowApprovalsRequired: Schema.NullOr(Schema.Int),
  mergedAt: PullRequestDetail.fields.mergedAt,
  mergeCommitSha: Schema.NullOr(Schema.String),
  unresolvedThreads: Schema.NullOr(Schema.Int),
};

export const ReadPullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  ...Struct.map(PullRequestReadHeader, Schema.optionalKey),
  visibility: Schema.optional(PullRequestVisibility).annotate({
    description: "Only on a host with private PRs.",
  }),
  headSha: Schema.NullOr(Schema.String),
  mergeQueueRemoval: PullRequestDetail.fields.mergeQueueRemoval,
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  unresolvedThreadsTruncated: Schema.optional(Schema.Literal(true)).annotate({
    description: "unresolvedThreads is a lower bound.",
  }),
  body: Schema.optional(Schema.String),
  checkRuns: Schema.optional(Schema.Array(PullRequestCheck)),
  conversation: Schema.optional(
    Schema.Struct({
      reviewThreads: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            path: Schema.String,
            line: Schema.NullOr(Schema.Int),
            isResolved: Schema.Boolean,
            isOutdated: Schema.Boolean,
            comments: Schema.Array(ReadComment),
            moreComments: Schema.Boolean,
          }),
        ),
      ),
      comments: Schema.optional(
        Schema.Array(
          Schema.Struct({
            ...ReadComment.fields,
            id: Schema.String,
            kind: PullRequestCommentKind,
            fullTextCursor: Schema.optionalKey(Schema.String),
            path: Schema.NullOr(Schema.String),
            reviewState: Schema.NullOr(Schema.String),
          }),
        ),
      ),
      truncated: Schema.Boolean,
      nextCursor: Schema.NullOr(Schema.String),
    }),
  ),
  diff: Schema.optional(
    Schema.Struct({
      patch: Schema.optionalKey(Schema.String),
      patchFile: Schema.optionalKey(Schema.String),
      diffCursor: Schema.NullOr(Schema.String),
      truncated: Schema.Boolean,
      nextCursor: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ReadPullRequestResult = typeof ReadPullRequestResult.Type;

export const ListPullRequestsResult = Schema.Struct({
  pullRequests: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      url: Schema.String,
      author: Schema.NullOr(Schema.String),
      headBranch: Schema.String,
      baseBranch: Schema.String,
      state: PullRequestState,
      isDraft: Schema.Boolean,
      reviewDecision: Schema.NullOr(PullRequestReviewDecision),
      checksState: Schema.NullOr(PullRequestChecksState),
      updatedAt: Schema.String,
    }),
  ),
  truncated: Schema.Boolean,
  nextCursor: Schema.NullOr(Schema.String),
});
export type ListPullRequestsResult = typeof ListPullRequestsResult.Type;

export const CreatePullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  headBranch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  watch: Schema.optionalKey(PullRequestWatchUntil),
  watchError: Schema.optionalKey(Schema.String),
  checksState: Schema.optionalKey(PullRequestChecksState),
  created: Schema.Boolean.annotate({
    description: "False for an existing PR.",
  }),
  note: Schema.optional(Schema.String),
  next: Schema.optional(Schema.String),
});
export type CreatePullRequestResult = typeof CreatePullRequestResult.Type;

export const RespondToPullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  replied: Schema.optionalKey(Schema.Boolean),
  resolved: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  responses: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        reviewThreadId: Schema.String,
        replied: Schema.Boolean,
        resolved: Schema.NullOr(Schema.Boolean),
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
export type RespondToPullRequestResult = typeof RespondToPullRequestResult.Type;

export const MergePullRequestResult = Schema.Struct({
  ...PullRequestIdentity,
  state: Schema.NullOr(PullRequestState).annotate({
    description: "null if accepted but unverified.",
  }),
  note: Schema.optionalKey(Schema.String),
});
export type MergePullRequestResult = typeof MergePullRequestResult.Type;

const ReadPullRequestTool = Tool.make("pull_request_read", {
  description: "PR state and checks. Large diffs use patchFile.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    include: Schema.optional(
      Schema.Array(PullRequestReadSection).annotate({
        description: "Unresolved threads. Files show +/-.",
      }),
    ),
    includeResolved: Schema.optional(Schema.Boolean),
    includePassingChecks: Schema.optional(
      Schema.Boolean.annotate({
        description: "Include success, skipped, neutral.",
      }),
    ),
    diffPath: Schema.optionalKey(TrimmedNonEmptyString),
    diffCursor: Schema.optionalKey(TrimmedNonEmptyString),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: ReadPullRequestResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Read pull request")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const ListPullRequestsTool = Tool.make("pull_request_list", {
  description: "List repo PRs by latest update.",
  parameters: Schema.Struct({
    state: Schema.optional(PullRequestListState.annotate({ description: "Default: open." })),
    involvement: Schema.optional(PullRequestInvolvement),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    cursor: Schema.optional(TrimmedNonEmptyString),
  }),
  success: ListPullRequestsResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "List pull requests")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const CreatePullRequestTool = Tool.make("pull_request_create", {
  description:
    "Push this branch or head in another worktree. Open/link its PR or return the open PR.",
  parameters: Schema.Struct({
    head: Schema.optional(TrimmedNonEmptyString),
    title: TrimmedNonEmptyString,
    body: Schema.String,
    base: Schema.optional(TrimmedNonEmptyString),
    watch: Schema.optionalKey(
      Schema.Literals(["checks", "merged"]).annotate({
        description:
          "checks: follow next for current CI and wake on changes. merged: also wake on reviews and conflicts until the PR merges or closes. Omit: no watch.",
      }),
    ),
    draft: Schema.optional(Schema.Boolean),
    private: Schema.optional(Schema.Boolean).annotate({
      description: "Refused before any push.",
    }),
  }),
  success: CreatePullRequestResult,
  failure: PullRequestToolError,
  dependencies: [...forgeDependencies, GitManager.GitManager],
})
  .annotate(Tool.Title, "Create pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const UpdateNames = Schema.Array(TrimmedNonEmptyString).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(25),
);

const UpdatePullRequestTool = Tool.make("pull_request_update", {
  description:
    "Edit PR title, body, labels, reviewers, state, or readiness (`ready=false` drafts it).",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    title: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(Schema.String),
    ready: Schema.optional(Schema.Boolean),
    updateBranch: Schema.optionalKey(Schema.Literal(true)),
    state: Schema.optional(Schema.Literals(["open", "closed"])),
    addLabels: Schema.optional(UpdateNames),
    removeLabels: Schema.optional(UpdateNames),
    requestReviewers: Schema.optional(UpdateNames.annotate({ description: "Logins or org/team." })),
  }),
  success: Schema.Struct(PullRequestIdentity),
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Update pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const ThreadResponse = Schema.Struct({
  reviewThreadId: TrimmedNonEmptyString,
  body: Schema.optional(TrimmedNonEmptyString),
  resolved: Schema.optional(Schema.Boolean),
});

const RespondToPullRequestTool = Tool.make("pull_request_respond", {
  description:
    "Reply, resolve, or reopen review threads (`responses` batches, each with its own `error`). Omit `reviewThreadId` for a PR comment.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    reviewThreadId: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(TrimmedNonEmptyString),
    resolved: Schema.optional(Schema.Boolean),
    responses: Schema.optional(
      Schema.Array(ThreadResponse).check(Schema.isMinLength(1), Schema.isMaxLength(25)),
    ),
  }),
  success: RespondToPullRequestResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Respond on pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

export const ReviewLineComment = Schema.Struct({
  path: TrimmedNonEmptyString,
  line: PositiveInt,
  startLine: Schema.optional(PositiveInt),
  side: Schema.optional(
    Schema.Literals(["new", "old"]).annotate({
      description: "Default new. old: base line numbers for removals.",
    }),
  ),
  body: TrimmedNonEmptyString,
});
export type ReviewLineComment = typeof ReviewLineComment.Type;

const ReviewPullRequestTool = Tool.make("pull_request_review", {
  description:
    "Approve, request changes, or comment (optional line comments). Approval needs matching `expectedHeadSha` from `pull_request_read.headSha`.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    verdict: PullRequestReviewVerdict,
    expectedHeadSha: Schema.optional(TrimmedNonEmptyString),
    body: Schema.optional(Schema.String),
    comments: Schema.optional(Schema.Array(ReviewLineComment).check(Schema.isMaxLength(50))),
  }),
  success: Schema.Struct(PullRequestIdentity),
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Review pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const MergePullRequestTool = Tool.make("pull_request_merge", {
  description: "Merge if `expectedHeadSha` from `pull_request_read.headSha` matches.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    expectedHeadSha: Schema.optionalKey(TrimmedNonEmptyString),
    method: Schema.optional(PullRequestMergeMethod),
    disableAutoMerge: Schema.optionalKey(Schema.Literal(true)),
    auto: Schema.optional(
      Schema.Boolean.annotate({
        description: "Merge when checks pass.",
      }),
    ),
    stack: Schema.optional(
      Schema.Boolean.annotate({
        description: "Include lower stack layers.",
      }),
    ),
  }),
  success: MergePullRequestResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Merge pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

export const CheckLogsResult = Schema.Struct({
  ...PullRequestIdentity,
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      url: Schema.NullOr(Schema.String),
      log: Schema.NullOr(Schema.String),
      annotations: Schema.optionalKey(Schema.Array(PullRequestCheckAnnotation)),
      truncated: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type CheckLogsResult = typeof CheckLogsResult.Type;

export const RerunChecksResult = Schema.Struct({
  ...PullRequestIdentity,
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rerun: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type RerunChecksResult = typeof RerunChecksResult.Type;

const CheckLogsTool = Tool.make("ci_logs", {
  description: "Tail failed checks or match names. Include check annotations.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    check: Schema.optional(TrimmedNonEmptyString),
    filter: Schema.optionalKey(TrimmedNonEmptyString),
    failedStepOnly: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Keep only the steps that failed. Default true for failed checks.",
      }),
    ),
    tailLines: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 })).annotate({
        description: "Default: 80 when only failed steps are kept, else 200.",
      }),
    ),
  }),
  success: CheckLogsResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Read CI logs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

const RerunChecksTool = Tool.make("ci_rerun", {
  description: "Rerun failing PR checks or one named check.",
  parameters: Schema.Struct({
    ...ThreadPullRequestInput.fields,
    check: Schema.optional(TrimmedNonEmptyString),
  }),
  success: RerunChecksResult,
  failure: PullRequestToolError,
  dependencies: forgeDependencies,
})
  .annotate(Tool.Title, "Re-run CI")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutThreadForge);

export const PullRequestsToolkit = Toolkit.make(
  LinkPullRequestTool,
  UnlinkPullRequestTool,
  ListThreadPullRequestsTool,
  WatchPullRequestTool,
  ReadPullRequestTool,
  ListPullRequestsTool,
  CreatePullRequestTool,
  UpdatePullRequestTool,
  RespondToPullRequestTool,
  ReviewPullRequestTool,
  MergePullRequestTool,
  CheckLogsTool,
  RerunChecksTool,
);

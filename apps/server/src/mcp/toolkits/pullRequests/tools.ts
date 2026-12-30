import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import {
  CheckLogsInput,
  CheckLogsResult,
  CreatePullRequestInput,
  CreatePullRequestResult,
  LinkPullRequestInput,
  LinkPullRequestResult,
  LinkPullRequestsResult,
  ListPullRequestsInput,
  ListPullRequestsResult,
  ListThreadPullRequestsInput,
  ListThreadPullRequestsResult,
  MergePullRequestInput,
  MergePullRequestResult,
  PullRequestIdentity,
  PullRequestToolError,
  ReadPullRequestInput,
  ReadPullRequestResult,
  RerunChecksInput,
  RerunChecksResult,
  RespondToPullRequestInput,
  RespondToPullRequestResult,
  ReviewPullRequestInput,
  UnlinkPullRequestInput,
  UnlinkPullRequestResult,
  UnlinkPullRequestsResult,
  UpdatePullRequestInput,
  WatchPullRequestInput,
  WatchPullRequestResult,
} from "../../pullRequests/errors.ts";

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

const LinkPullRequestTool = Tool.make("link_pull_request", {
  description:
    "Link PRs by url, number, repository/number, or urls. Settles the thread on merge. Batch returns groups and invalidUrls.",
  parameters: LinkPullRequestInput,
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
  parameters: UnlinkPullRequestInput,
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
  parameters: ListThreadPullRequestsInput,
  success: ListThreadPullRequestsResult,
  failure: PullRequestToolError,
  dependencies,
})
  .annotate(Tool.Title, "List thread pull requests")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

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

const ReadPullRequestTool = Tool.make("pull_request_read", {
  description: "PR state and checks. Large diffs use patchFile.",
  parameters: ReadPullRequestInput,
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
  parameters: ListPullRequestsInput,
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
  parameters: CreatePullRequestInput,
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

const UpdatePullRequestTool = Tool.make("pull_request_update", {
  description:
    "Edit PR title, body, labels, reviewers, state, or readiness (`ready=false` drafts it).",
  parameters: UpdatePullRequestInput,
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

const RespondToPullRequestTool = Tool.make("pull_request_respond", {
  description:
    "Reply, resolve, or reopen review threads (`responses` batches, each with its own `error`). Omit `reviewThreadId` for a PR comment.",
  parameters: RespondToPullRequestInput,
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

const ReviewPullRequestTool = Tool.make("pull_request_review", {
  description:
    "Approve, request changes, or comment (optional line comments). Approval needs matching `expectedHeadSha` from `pull_request_read.headSha`.",
  parameters: ReviewPullRequestInput,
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
  parameters: MergePullRequestInput,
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

const CheckLogsTool = Tool.make("ci_logs", {
  description: "Tail failed checks or match names. Include check annotations.",
  parameters: CheckLogsInput,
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
  parameters: RerunChecksInput,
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

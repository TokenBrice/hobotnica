import * as Schema from "effect/Schema";

import {
  GitRefName,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RepositoryIdentity } from "./environment.ts";
import { ThreadIssueLink } from "./issue.ts";
import { OrchestratorMcpClientRequestId } from "./orchestratorMcp.ts";
import { WorktreeCleanupOutcome } from "./orchestrationV2.ts";
import { ProjectScript } from "./project.ts";
import { PullRequestState } from "./pullRequest.ts";
import { ThreadPullRequestLink } from "./threadPullRequest.ts";
import { WorktreeSetupStage } from "./worktreeSetup.ts";
import { TaskFolder } from "./workspaceFolders.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: GitRefName,
  allowDirtyRoot: Schema.optionalKey(Schema.Boolean),
  baseRef: Schema.optional(
    GitRefName.annotate({
      description: "Default: checked-out branch.",
    }),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
      description: "Work to resume in the worktree next turn. Omitted: thread waits.",
    }),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  baseRef: GitRefName,
  startedFromOrigin: Schema.Boolean,
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

export const WorktreeMcpCleanupInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  taskIds: Schema.optionalKey(
    Schema.Array(NodeId).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  ),
  waveId: Schema.optionalKey(TrimmedNonEmptyString),
  waveIds: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  ),
  clientRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
  deleteBranch: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(
    ({ threadId, taskIds, waveId, waveIds }) =>
      [threadId, taskIds, waveId, waveIds].filter((selector) => selector !== undefined).length ===
        1 || "Pass exactly one of threadId, taskIds, waveId, or waveIds.",
  ),
);
export type WorktreeMcpCleanupInput = typeof WorktreeMcpCleanupInput.Type;

export const WorktreeMcpCleanupResult = Schema.Struct({
  checkouts: Schema.Array(WorktreeCleanupOutcome),
  branches: Schema.Array(WorktreeCleanupOutcome),
  reconciliationPending: Schema.optionalKey(Schema.Literal(true)),
  reconciliationReason: Schema.optionalKey(Schema.String),
});
export type WorktreeMcpCleanupResult = typeof WorktreeMcpCleanupResult.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "thread_not_found",
      "project_not_found",
      "already_in_worktree",
      "handoff_in_progress",
      "invalid_request",
      "operation_failed",
      "thread_credential_required",
    ]),
    message: Schema.String,
  },
) {}

export const WorktreeMcpCleanupChild = Schema.Struct({
  taskId: NodeId,
  threadId: Schema.NullOr(ThreadId),
  seatIndex: Schema.optionalKey(NonNegativeInt),
  label: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["removed", "already_removed", "kept", "skipped", "failed"]),
  reason: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(WorktreeMcpCleanupResult),
  failure: Schema.optionalKey(
    Schema.Struct({ code: WorktreeMcpFailure.fields.code, message: Schema.String }),
  ),
});
export type WorktreeMcpCleanupChild = typeof WorktreeMcpCleanupChild.Type;

export const WorktreeMcpCleanupBatchResult = Schema.Struct({
  children: Schema.Array(WorktreeMcpCleanupChild),
});
export type WorktreeMcpCleanupBatchResult = typeof WorktreeMcpCleanupBatchResult.Type;

export const WorktreeMcpCleanupOutput = Schema.Union([
  WorktreeMcpCleanupResult,
  WorktreeMcpCleanupBatchResult,
]);
export type WorktreeMcpCleanupOutput = typeof WorktreeMcpCleanupOutput.Type;

export const WorktreeMcpStatusResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  defaultBranch: Schema.NullOr(Schema.String),
  repositoryIdentity: Schema.NullOr(RepositoryIdentity),
  taskFolder: Schema.NullOr(TaskFolder),
  scripts: Schema.Array(Schema.String),
  setupActive: Schema.Boolean,
  setupScript: Schema.NullOr(
    Schema.Struct({
      status: WorktreeSetupStage.fields.status,
      detail: WorktreeSetupStage.fields.detail,
      tail: WorktreeSetupStage.fields.tail,
      name: Schema.optionalKey(TrimmedNonEmptyString),
      terminalId: Schema.optionalKey(TrimmedNonEmptyString),
      async: Schema.optionalKey(Schema.Boolean),
      exitCode: Schema.optionalKey(Schema.NullOr(Schema.Int)),
      durationMs: Schema.optionalKey(NonNegativeInt),
    }),
  ),
  pullRequests: Schema.Array(
    Schema.Struct({
      url: TrimmedNonEmptyString,
      number: Schema.Number,
      state: Schema.NullOr(PullRequestState),
    }),
  ),
  issues: Schema.Array(Schema.Struct({ url: TrimmedNonEmptyString, key: TrimmedNonEmptyString })),
  /** Full scripts and links, only when the call sets `verbose`. */
  details: Schema.optionalKey(
    Schema.Struct({
      scripts: Schema.Array(ProjectScript),
      pullRequests: Schema.Array(ThreadPullRequestLink),
      issues: Schema.Array(ThreadIssueLink),
    }),
  ),
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `hobotnica_worktree_handoff`.",
  }),
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

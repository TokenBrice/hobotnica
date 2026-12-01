import {
  WorktreeMcpFailure,
  WorktreeMcpCleanupInput,
  WorktreeMcpCleanupResult,
  WorkspaceAddTaskFolderRepositoryInput,
  TaskFolder,
  VerifyGateFailure,
  VerifyGateName,
  VerifyGateListResult,
  VerifyGateListInput,
  VerifyGateToolResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  VcsListRefsInput,
  VcsListRefsResult,
  WorktreeMcpHandoffInput,
  WorktreeMcpHandoffResult,
  WorktreeMcpStatusResult,
  ThreadId,
  RunId,
  TurnDiffError,
  VerifyGateError,
} from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  VerificationOracleService,
  verifyGateToolName,
} from "../../../vcs/VerificationOracleService.ts";
import { TurnCheckpointService } from "../../../orchestration-v2/TurnCheckpointService.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  WorktreeMcpService.WorktreeMcpService,
];

const WorktreeToolFailure = Schema.Union([WorktreeMcpFailure, OrchestratorMcpFailure]);

const worktreeWritesVisible = McpInvocationContext.allEnabled(
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenFromSubagents,
  McpInvocationContext.hiddenWithoutWorktree,
);

const WorktreeCleanupTool = Tool.make("hobotnica_worktree_cleanup", {
  description: "Remove a merged, clean child worktree. Optionally delete branches created for it.",
  parameters: WorktreeMcpCleanupInput,
  success: WorktreeMcpCleanupResult,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, worktreeWritesVisible);

const WorktreeAddRepoTool = Tool.make("hobotnica_worktree_add_repo", {
  description: "Attach a project repository by folderId from worktree status or project read.",
  parameters: Schema.Struct({
    ...WorkspaceAddTaskFolderRepositoryInput.fields,
    threadId: Schema.optionalKey(ThreadId),
  }),
  success: TaskFolder,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, worktreeWritesVisible);

const WorktreeHandoffTool = Tool.make("hobotnica_worktree_handoff", {
  description:
    "Move this thread to a new worktree. Call last: it ends the session. Resume there with continuationPrompt. Fails in an existing worktree.",
  parameters: WorktreeMcpHandoffInput,
  success: WorktreeMcpHandoffResult,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Hand off thread to a git worktree")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.allEnabled(
      McpInvocationContext.hiddenFromOutsideClients,
      McpInvocationContext.hiddenFromSubagents,
    ),
  );

const WorktreeStatusTool = Tool.make("hobotnica_worktree_status", {
  description:
    "Report this thread’s worktree, branch, project root, and `startFromOrigin` default.",
  // No `parameters`: Tool.make defaults to Tool.EmptyParams, which serializes
  // to a top-level `type: "object"` JSON Schema. An explicit empty
  // Schema.Struct({}) serializes to `anyOf: [object, array]`, which is not a
  // valid MCP tool input schema and makes clients reject the whole server.
  success: WorktreeMcpStatusResult,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get thread worktree status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorktreeListTool = Tool.make("hobotnica_worktree_list", {
  description: "List branch refs and checkout paths. Defaults to this thread’s workspace.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    query: VcsListRefsInput.fields.query,
    cursor: VcsListRefsInput.fields.cursor,
    limit: VcsListRefsInput.fields.limit,
    refKind: VcsListRefsInput.fields.refKind,
    includeMatchingRemoteRefs: VcsListRefsInput.fields.includeMatchingRemoteRefs,
  }),
  success: VcsListRefsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    WorktreeMcpService.WorktreeMcpService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const VerifyGateTool = Tool.make(verifyGateToolName, {
  description: "Run an operator-approved verification gate in this thread.",
  parameters: Schema.Struct({ gate: VerifyGateName }),
  success: VerifyGateToolResult,
  failure: Schema.Union([VerifyGateFailure, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    VerificationOracleService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.verificationGateVisible);

const VerifyGateListTool = Tool.make("hobotnica_verify_gate_list", {
  description: "List gates and proposals or page a receipt log.",
  parameters: VerifyGateListInput,
  success: VerifyGateListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    VerificationOracleService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CheckpointDiffTool = Tool.make("hobotnica_checkpoint_diff", {
  description: "Read this thread’s turn or verified green diff.",
  parameters: Schema.Struct({
    target: Schema.Literals(["turn", "green"]),
    runId: Schema.optionalKey(RunId),
    gate: Schema.optionalKey(VerifyGateName),
    repository: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
    path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  }),
  success: Schema.Struct({
    patch: Schema.String,
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        additions: Schema.NullOr(Schema.Int),
        deletions: Schema.NullOr(Schema.Int),
      }),
    ),
    truncated: Schema.Boolean,
    repositories: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          state: Schema.Literals(["changed", "unchanged", "unavailable"]),
        }),
      ),
    ),
  }),
  failure: Schema.Union([OrchestratorMcpFailure, TurnDiffError, VerifyGateError]),
  failureMode: "return",
  dependencies: [...dependencies, TurnCheckpointService, VerificationOracleService],
})
  .annotate(Tool.Readonly, true)
  .annotate(
    McpSchema.EnabledWhen,
    McpInvocationContext.allEnabled(
      McpInvocationContext.hiddenFromOutsideClients,
      McpInvocationContext.hiddenFromSubagents,
    ),
  );

export const WorktreeToolkit = Toolkit.make(
  CheckpointDiffTool,
  WorktreeHandoffTool,
  WorktreeCleanupTool,
  WorktreeAddRepoTool,
  WorktreeStatusTool,
  WorktreeListTool,
  VerifyGateTool,
  VerifyGateListTool,
);

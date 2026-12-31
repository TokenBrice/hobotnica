import * as Struct from "effect/Struct";
import { McpModelSelection } from "../../advertisedJsonSchema.ts";
import { McpAttachmentInput } from "../attachment/input.ts";
import {
  clampedPositiveInt,
  DelegatedWakeGroup,
  NonNegativeInt,
  ModelSelection,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  RuntimeMode,
  ProviderInteractionMode,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectId,
  RepositoryIdentity,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@hobotnica/contracts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectFileLoader from "../../../project/ProjectFileLoader.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
/**
 * A listed project. Clients outside a thread get every `Project` field. An agent's rows only
 * identify the project; `hobotnica_project_read` returns the rest.
 */
const ProjectListRow = Schema.Struct({
  ...Project.fields,
  repositoryIdentity: Schema.optional(
    Schema.NullOr(RepositoryIdentity.mapFields(Struct.mapPick(["locator"], Schema.optional))),
  ),
  ...Struct.map(
    Struct.pick(Project.fields, [
      "defaultModelSelection",
      "scripts",
      "createdAt",
      "updatedAt",
      "deletedAt",
    ]),
    Schema.optional,
  ),
  chiefOfStaffThreadId: Schema.optional(ThreadId),
});
export type ProjectListRow = typeof ProjectListRow.Type;
const ProjectListTool = Tool.make("hobotnica_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(ProjectListRow),
    nextCursor: Schema.NullOr(NonNegativeInt),
    globalChiefOfStaffThreadId: Schema.optional(ThreadId),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("hobotnica_project_read", {
  ...shared,
  description: "Read project workspace and scripts. Defaults to this thread's.",
  parameters: Schema.Struct({
    projectId: Schema.optionalKey(ProjectId),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("hobotnica_project_create", {
  ...shared,
  description:
    "Register a folder once. Without workspaceRoot, init a repo from title. The project survives commitError.",
  parameters: Schema.Struct({
    ...Struct.omit(ProjectCreatePayload.fields, ["defaultModelSelection"]),
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);
const ProjectUpdateTool = Tool.make("hobotnica_project_update", {
  ...shared,
  description: "Patch project settings.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    ...Struct.omit(ProjectUpdatePayload.fields, ["projectIcon", "faviconPath", "pinned"]),
    defaultModelSelection: Schema.optional(Schema.NullOr(McpModelSelection)),
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);
const ProjectDeleteTool = Tool.make("hobotnica_project_delete", {
  ...shared,
  description: "Delete a project, keeping its folder. Nonempty needs `force:true`.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);
const ProjectCloneTool = Tool.make("hobotnica_project_clone", {
  ...shared,
  description: "Clone into a new or empty folder and register it.",
  parameters: Schema.Struct({
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

// MCP resolves an omitted base before dispatch. Commands and events always carry a concrete ref.
const McpThreadLaunchWorkspaceStrategy = Schema.Union([
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[0],
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[1],
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[2].mapFields((fields) => ({
    ...fields,
    baseRef: Schema.optional(fields.baseRef),
  })),
]);
export type McpThreadLaunchWorkspaceStrategy = typeof McpThreadLaunchWorkspaceStrategy.Type;

const ThreadLaunchTool = Tool.make("hobotnica_thread_launch", {
  ...shared,
  description: "Launch a top-level thread by `projectId` or `scratch`. Cite `link`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(Schema.Boolean),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(McpModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      McpThreadLaunchWorkspaceStrategy.annotate({
        description:
          "Omit for CoS default (worktree from HEAD, shared root if no commit, own Scratch folder) or project settings. Explicit worktree needs a commit.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Chief of Staff (CoS) needs it or attachments.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "Needs message.",
      }),
    ),
    watch: Schema.optional(
      Schema.Boolean.annotate({ description: "Wake on settle/blocker. CoS default: true." }),
    ),
    wakeGroup: Schema.optionalKey(DelegatedWakeGroup),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
    watching: Schema.optional(Schema.Boolean),
    next: Schema.optional(Schema.String),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ProjectFileLoader.ProjectFileLoader,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonChiefOfStaffThreads);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);

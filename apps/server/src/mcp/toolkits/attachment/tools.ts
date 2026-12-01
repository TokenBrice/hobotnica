import { McpAttachmentInput } from "./input.ts";
import {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  MessageId,
  RunId,
  ThreadId,
  OrchestrationV2RunStatus,
  OrchestratorMcpFailure,
  OrchestratorMcpClientRequestId,
} from "@hobotnica/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ServerSecretStore from "../../../security/ServerSecretStore.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ServerConfig from "../../../config.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerConfig.ServerConfig,
    ServerSecretStore.ServerSecretStore,
    FileSystem.FileSystem,
    SecureRandom.SecureRandom,
  ],
};
const AttachmentUploadTool = Tool.make("hobotnica_attachment_prepare_upload", {
  ...shared,
  description:
    "Get an upload URL. POST the file's exact bytes to `uploadUrl` (else this server's `relativeUrl`), then send via `hobotnica_thread_send_attachments` with the returned `attachmentId`.",
  parameters: Schema.Struct({ upload: AttachmentCreateUploadUrlInput }),
  success: Schema.Struct({
    ...AttachmentCreateUploadUrlResult.fields,
    uploadUrl: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
const AttachmentDiscardTool = Tool.make("hobotnica_attachment_discard", {
  ...shared,
  description: "Discard a pending upload (not a sent attachment).",
  parameters: AttachmentDeleteInput,
  success: Schema.Struct({}),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
const AttachmentSendTool = Tool.make("hobotnica_thread_send_attachments", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    DocumentText.DocumentText,
    ServerSettings.ServerSettingsService,
    Path.Path,
    Project.ProjectService,
  ],
  description:
    "Send up to 8 uploaded attachments or absolute localPaths from your workspace or preview folder. Reuse clientRequestId to retry. Target modes cannot exceed yours.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    message: Schema.optional(Schema.String.check(Schema.isMaxLength(120000))),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    localPaths: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(8))),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }).check(
    Schema.makeFilter(({ attachments, localPaths }) => {
      const count = (attachments?.length ?? 0) + (localPaths?.length ?? 0);
      return (count > 0 && count <= 8) || "Pass 1 to 8 attachments and localPaths combined.";
    }),
  ),
  success: Schema.Struct({
    threadId: ThreadId,
    messageId: MessageId,
    runId: RunId,
    status: OrchestrationV2RunStatus,
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
export const AttachmentToolkit = Toolkit.make(
  AttachmentUploadTool,
  AttachmentDiscardTool,
  AttachmentSendTool,
);

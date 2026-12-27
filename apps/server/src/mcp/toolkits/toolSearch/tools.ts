import { OrchestratorMcpFailure } from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description:
    "Load Hobotnica tools you do not have yet, then call them by name, or through tool_call if listed. Search by name or purpose: threads (hobotnica_thread_*), projects (hobotnica_project_*), worktrees (hobotnica_worktree_*), preview_* browser, html_preview/html_render, pull requests, issues, attachments, request_secret. Exact names work too.",
  parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optionalKey(Schema.Unknown),
      }),
    ),
    totalMatches: Schema.optionalKey(Schema.Int),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool);

const ToolCallRequest = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

/** Its handler returns the call to make; `McpHttpServer` makes it, as a call to that tool. */
export const ToolCallTool = Tool.make(McpToolExposure.TOOL_CALL, {
  description:
    "Run a Hobotnica tool you do not have by its exact name. Take its arguments from the inputSchema tool_search returns.",
  parameters: ToolCallRequest,
  success: ToolCallRequest,
  failure: OrchestratorMcpFailure,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolCallToolkit = Toolkit.make(ToolCallTool);

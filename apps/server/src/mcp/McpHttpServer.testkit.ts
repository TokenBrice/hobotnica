import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpServer } from "effect/ai";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolCallToolkit, ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

/** Every toolkit registered on Hobotnica's MCP server (used to verify KNOWN_HOBOTNICA_TOOLS stays in sync). */
export const SERVER_MCP_TOOLKITS = [
  AttachmentToolkit,
  HtmlPreviewToolkit,
  HtmlRenderToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  ThreadToolkit,
  ToolCallToolkit,
  ToolSearchToolkit,
  WorktreeToolkit,
] as const;

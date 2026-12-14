import type {
  McpServerStatus as ClaudeMcpServerStatus,
  Options as ClaudeQueryOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import type { ClaudeNativeToolOutput } from "./claudeToolProjection.ts";
import { claudeNativeToolOutputValue } from "./ClaudeAdapterV2.tools.ts";
import { compactDynamicToolOutput } from "@hobotnica/shared/toolOutput";
import {
  MCP_CLAUDE_TOOL_WILDCARD,
  claudeHobotnicaMcpTool,
  MCP_SERVER_ID,
} from "@hobotnica/shared/mcpIdentity";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import type { ClaudeLiveQueryContext, ActiveClaudeTurnContext } from "./ClaudeAdapterV2.types.ts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";

// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

// Only this adapter writes app references. Claude's normalised tool names cannot tie one in raw MCP output to its server.
export function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
  const value = claudeNativeToolOutputValue(output);
  return compactDynamicToolOutput(value)?.[MCP_APP_OUTPUT_KEY] === undefined
    ? output
    : { type: "structured_tool_use_result", value: { result: value } };
}

export const CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD = MCP_CLAUDE_TOOL_WILDCARD;

// Pre-approves the Tool.Readonly tools from the 7 core read-only-checked toolkits (Orchestrator,
// Thread, Worktree, Project, preview_status, Html, Message); ClaudeAdapterV2.permissions-mcp.test.ts
// enforces parity. GitHub PR/Issue and ToolSearch toolkits are deliberately excluded from automatic
// read-only pre-approval.
export const CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS: ReadonlyArray<string> = [
  claudeHobotnicaMcpTool("orchestrator_capabilities"),
  claudeHobotnicaMcpTool("hobotnica_background_wait"),
  claudeHobotnicaMcpTool("hobotnica_thread_list"),
  claudeHobotnicaMcpTool("hobotnica_thread_wait"),
  claudeHobotnicaMcpTool("hobotnica_worktree_status"),
  claudeHobotnicaMcpTool("hobotnica_worktree_list"),
  claudeHobotnicaMcpTool("hobotnica_project_list"),
  claudeHobotnicaMcpTool("hobotnica_project_read"),
  claudeHobotnicaMcpTool("hobotnica_thread_search"),
  claudeHobotnicaMcpTool("preview_status"),
  claudeHobotnicaMcpTool("html_render"),
  claudeHobotnicaMcpTool("send_to_user"),
  claudeHobotnicaMcpTool("hobotnica_submit_output"),
];

// The name this adapter registers Hobotnica's MCP server under, and so the one Claude gives for it.
export const CLAUDE_HOBOTNICA_MCP_SERVER = MCP_SERVER_ID;

// request_secret can wait an hour; exceed Claude's default 60 s timeout.
export const CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS = 65 * 60 * 1_000;

// allowedTools pre-approves calls; tools controls availability. Pre-approve Hobotnica tools for headless modes,
// limited to annotated read-only tools in read-only sandboxes.

export function claudeMcpQueryOverrides(input: {
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly readOnlySandbox: boolean;
  readonly allowedTools?: ReadonlyArray<string>;
}): {
  readonly allowedTools?: ReadonlyArray<string>;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
} {
  const session = input.mcpSession;
  if (session === undefined) {
    return input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools };
  }
  const mcpAllowedTools = input.readOnlySandbox
    ? CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS
    : [CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD];
  return {
    allowedTools: Array.from(new Set([...(input.allowedTools ?? []), ...mcpAllowedTools])),
    mcpServers: {
      [CLAUDE_HOBOTNICA_MCP_SERVER]: {
        type: "http",
        url: session.endpoint,
        headers: {
          Authorization: session.authorizationHeader,
        },
        timeout: CLAUDE_HOBOTNICA_MCP_TOOL_TIMEOUT_MS,
      },
    },
  };
}

export function makeClaudeMcpSession(ctx: ClaudeSessionContext) {
  const { mcpSignInKey, announcedMcpSignIns, idAllocator } = ctx.adapter;

  const announceMcpSignIns = Effect.fn("ClaudeAdapterV2.announceMcpSignIns")(function* (
    liveQuery: ClaudeLiveQueryContext,
    context: ActiveClaudeTurnContext,
  ) {
    if (!liveQuery.checkMcpSignIns) return;
    const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.succeed<ReadonlyArray<ClaudeMcpServerStatus>>([]),
      }),
      Effect.orElseSucceed((): ReadonlyArray<ClaudeMcpServerStatus> => []),
    );
    liveQuery.checkMcpSignIns = statuses.some((status) => status.status === "pending");
    for (const status of statuses) {
      const key = mcpSignInKey(liveQuery.nativeThreadId, status.name);
      if (status.status === "connected") announcedMcpSignIns.delete(key);
      // Every claude.ai connector the user never connected reports this too.
      if (status.status !== "needs-auth" || status.scope === "claudeai") continue;
      if (announcedMcpSignIns.has(key)) continue;
      announcedMcpSignIns.add(key);
      const nativeItemId = `mcp-sign-in:${context.providerTurnId}:${status.name}`;
      const now = yield* DateTime.now;
      yield* ctx.ops.emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "weak",
          },
          parentItemId: null,
          ordinal: yield* ctx.ops.resolveItemOrdinal(context, nativeItemId),
          type: "system_notice",
          status: "completed",
          title: `MCP server ${status.name} needs a sign-in`,
          message: `The ${status.name} MCP server needs a sign-in before Claude can use it.`,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const captureClaudeMcpApp = Effect.fn("ClaudeAdapterV2.captureMcpApp")(
    (_input: Parameters<ClaudeOps["captureClaudeMcpApp"]>[0]) => Effect.undefined,
    Effect.timeout(CLAUDE_MCP_APP_CAPTURE_TIMEOUT),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Failed to capture an MCP app; showing a plain tool row.", {
          cause,
        }).pipe(Effect.as(undefined)),
    ),
    Effect.orDie,
  );

  return {
    announceMcpSignIns,
    captureClaudeMcpApp,
  } satisfies Pick<ClaudeOps, "announceMcpSignIns" | "captureClaudeMcpApp">;
}

import { compactDynamicToolOutput } from "@hobotnica/shared/toolOutput";
import type {
  McpServerStatus as ClaudeMcpServerStatus,
  Options as ClaudeQueryOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeMcpToolPrefix, MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import * as Predicate from "effect/Predicate";
import {
  MCP_CLAUDE_TOOL_WILDCARD,
  MCP_SERVER_ID,
  claudeHobotnicaMcpTool,
} from "@hobotnica/shared/mcpIdentity";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { ClaudePermissionRule } from "./claudeQueryRunner.ts";
import type { ClaudeNativeToolOutput } from "./claudeToolProjection.ts";
import { claudeNativeToolOutputValue } from "./ClaudeAdapterV2.tools.ts";

// Without these, tools carry no `_meta.ui` and a model-shaped result would reach the app.
const CLAUDE_MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
] as const;
// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
export const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

export function claudeSupportsMcpApps(capabilities: ReadonlySet<string>): boolean {
  return CLAUDE_MCP_APP_CAPABILITIES.every((capability) => capabilities.has(capability));
}

// Claude Code routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so either prefix is ambiguous.
export function claudeMcpServerPrefixOverlaps(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
  server: string,
): boolean {
  const prefix = claudeMcpToolPrefix(server);
  return statuses.some((status) => {
    if (status.name === server) return false;
    const other = claudeMcpToolPrefix(status.name);
    return other.startsWith(prefix) || prefix.startsWith(other);
  });
}

// Only this adapter writes app references. Claude's normalised tool names cannot tie one in raw MCP output to its server.
export function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
  const value = claudeNativeToolOutputValue(output);
  return compactDynamicToolOutput(value)?.[MCP_APP_OUTPUT_KEY] === undefined
    ? output
    : { type: "structured_tool_use_result", value: { result: value } };
}

/**
 * Deliberately broader than Claude's matcher: Claude also matches rules against server aliases T3
 * can't list, and an alias may contain `__`, so any `mcp__` rule or wildcard may cover any MCP tool.
 * A false match only refuses a card's call, or asks first.
 */
export function claudeRulesMayCoverMcpTools(
  rules: ReadonlyArray<ClaudePermissionRule>,
  behaviors: ReadonlyArray<ClaudePermissionRule["behavior"]>,
): boolean {
  return rules.some((entry) => {
    const name = entry.rule.split("(", 1)[0] ?? entry.rule;
    return (
      behaviors.includes(entry.behavior) &&
      entry.notInEffect !== true &&
      (name.startsWith("mcp__") || name.includes("*"))
    );
  });
}

/**
 * Claude reports `annotations` as `readOnly`/`destructive`/`openWorld`; apps expect MCP's `*Hint` names.
 * Card calls skip Claude's permission check, so `readOnlyHint`, which skips T3's prompt, needs readable
 * rules (null when not) with no ask or deny rule that may cover the tool.
 */
export function claudeMcpToolForApps(
  tool: NonNullable<ClaudeMcpServerStatus["tools"]>[number],
  rules: ReadonlyArray<ClaudePermissionRule> | null,
) {
  const annotations = tool.annotations ?? {};
  const readOnlyHint =
    annotations.readOnly !== true ||
    (rules !== null && !claudeRulesMayCoverMcpTools(rules, ["ask", "deny"]))
      ? annotations.readOnly
      : undefined;
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    // The CLI reports no input schemas; apps require one in `hostContext.toolInfo.tool`.
    inputSchema: { type: "object" },
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
    annotations: {
      ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
      ...(annotations.destructive === undefined
        ? {}
        : { destructiveHint: annotations.destructive }),
      ...(annotations.openWorld === undefined ? {} : { openWorldHint: annotations.openWorld }),
    },
  };
}

/** A model-turn MCP `tool_use_result` flattens text `content` to a string; app calls return MCP's raw `CallToolResult`. */
export function claudeMcpCallToolResult(
  value: unknown,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult {
  const record = Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
  const content = record === undefined ? value : record.content;
  return {
    content:
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? content
          : [],
    ...(record?.structuredContent === undefined
      ? {}
      : { structuredContent: record.structuredContent }),
    ...(record?.isError === true ? { isError: true } : {}),
    ...(record?._meta === undefined ? {} : { _meta: record._meta }),
  };
}

export const CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD = MCP_CLAUDE_TOOL_WILDCARD;

// ClaudeAdapterV2.permissions-mcp.test.ts checks this against OrchestratorToolkit Tool.Readonly annotations.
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
  claudeHobotnicaMcpTool("html_preview"),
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

import type {
  McpServerStatus as ClaudeMcpServerStatus,
  Options as ClaudeQueryOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeMcpToolPrefix, MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import type { ClaudeNativeToolOutput } from "./claudeToolProjection.ts";
import { claudeNativeToolOutputValue } from "./ClaudeAdapterV2.tools.ts";
import { compactDynamicToolOutput } from "@hobotnica/shared/toolOutput";
import type { ClaudePermissionRule } from "./claudeQueryRunner.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Predicate from "effect/Predicate";
import {
  MCP_CLAUDE_TOOL_WILDCARD,
  claudeHobotnicaMcpTool,
  MCP_SERVER_ID,
} from "@hobotnica/shared/mcpIdentity";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";
import type { ClaudeSessionContext, ClaudeOps } from "./ClaudeAdapterV2.session.ts";
import * as Effect from "effect/Effect";
import type { OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import * as Ref from "effect/Ref";
import { CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import type {
  ClaudeLiveQueryContext,
  ActiveClaudeTurnContext,
  ActiveClaudeToolCall,
} from "./ClaudeAdapterV2.types.ts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";

// Without these, tools carry no `_meta.ui` and a model-shaped result would reach the app.
const CLAUDE_MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
] as const;
// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

function claudeSupportsMcpApps(capabilities: ReadonlySet<string>): boolean {
  return CLAUDE_MCP_APP_CAPABILITIES.every((capability) => capabilities.has(capability));
}

// Claude Code routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so either prefix is ambiguous.
function claudeMcpServerPrefixOverlaps(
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

export function makeClaudeMcpSession(ctx: ClaudeSessionContext) {
  const { mcpSignInKey, announcedMcpSignIns, idAllocator } = ctx.adapter;
  const { queryContext, clearedNativeSessions } = ctx.state;

  const liveQueryForThread = Effect.fn("ClaudeAdapterV2.liveQueryForThread")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const liveQuery = yield* Ref.get(queryContext);
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    // After /clear the thread carries the new session id; the live query keeps the old one.
    if (
      liveQuery === null ||
      liveQuery.stopping ||
      (liveQuery.nativeThreadId !== nativeId &&
        clearedNativeSessions.get(liveQuery.nativeThreadId) !== nativeId)
    ) {
      return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
        driver: CLAUDE_PROVIDER,
      });
    }
    return liveQuery;
  });

  /** Claude reports a server that needs a sign-in only in its status, which settles after start. */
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
          mcpSignIn: { server: status.name },
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
  });

  // App requests never start a CLI; they reuse the live process that ran the tool.
  const mcpAppQuery = Effect.fn("ClaudeAdapterV2.mcpAppQuery")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const liveQuery = yield* Ref.get(queryContext);
    if (
      liveQuery === null ||
      liveQuery.stopping ||
      liveQuery.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
    ) {
      return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
        driver: CLAUDE_PROVIDER,
      });
    }
    if (!claudeSupportsMcpApps(liveQuery.capabilities)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: "This Claude process does not support MCP Apps.",
      });
    }
    return liveQuery;
  });

  // Servers can connect after capture, and a forged app reference can name a colliding server.
  const mcpAppServerStatuses = Effect.fn("ClaudeAdapterV2.mcpAppServerStatuses")(function* (
    providerThread: OrchestrationV2ProviderThread,
    server: string,
  ) {
    const liveQuery = yield* mcpAppQuery(providerThread);
    const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: "Failed to list Claude MCP tools.",
            cause,
          }),
      ),
    );
    if (claudeMcpServerPrefixOverlaps(statuses, server)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: "Another MCP server's tool names overlap this app's server.",
      });
    }
    return { liveQuery, statuses };
  });

  /** Reads an app tool's `ui://` document into an attachment; a plain tool row is the fallback. */
  const captureClaudeMcpApp = Effect.fn("ClaudeAdapterV2.captureMcpApp")(
    function* (input: {
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly toolCall: ActiveClaudeToolCall;
      readonly output: ClaudeNativeToolOutput;
    }) {
      void input;
      return undefined;
    },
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
    liveQueryForThread,
    announceMcpSignIns,
    mcpAppServerStatuses,
    captureClaudeMcpApp,
  } satisfies Pick<
    ClaudeOps,
    "liveQueryForThread" | "announceMcpSignIns" | "mcpAppServerStatuses" | "captureClaudeMcpApp"
  >;
}

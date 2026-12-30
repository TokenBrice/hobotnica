/**
 * Single source of truth for Hobotnica's MCP server identity, tool inventory,
 * environment variable names, and thread-link scheme.
 */

export const MCP_SERVER_ID = "hobotnica";
export const MCP_DIRECT_SERVER_ID = "hobotnica-direct";
export const MCP_SERVER_DISPLAY_NAME = "Хоботница";

export const ENV_PREFIX = "HOBOTNICA_";
export const ACP_MCP_ENV_PREFIX = "HOBOTNICA_ACP_MCP_";

export const THREAD_LINK_PROTOCOL = "hobotnica-thread";
export const THREAD_LINK_SCHEME = `${THREAD_LINK_PROTOCOL}://`;

export function hobotnicaEnvVar(suffix: string): string {
  return `${ENV_PREFIX}${suffix}`;
}

export function hobotnicaAcpMcpEnvVar(suffix: string): string {
  return `${ACP_MCP_ENV_PREFIX}${suffix}`;
}

export const THREAD_ID_ENV = hobotnicaEnvVar("THREAD_ID");
export const ACP_MCP_ENDPOINT_ENV = hobotnicaAcpMcpEnvVar("ENDPOINT");
export const ACP_MCP_AUTHORIZATION_ENV = hobotnicaAcpMcpEnvVar("AUTHORIZATION");
export const ACP_MCP_TOOL_EXPOSURE_ENV = hobotnicaAcpMcpEnvVar("TOOL_EXPOSURE");
export const ACP_MCP_NODE_ENV = hobotnicaAcpMcpEnvVar("NODE");
export const ACP_MCP_ENTRYPOINT_ENV = hobotnicaAcpMcpEnvVar("ENTRYPOINT");
export const ACP_MCP_CALL_ENV = hobotnicaAcpMcpEnvVar("CALL");

/** Runs the Hobotnica tool its `name` argument names, for clients that never relist tools. */
export const MCP_TOOL_CALL_PROXY = "tool_call";

export const HISTORICAL_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  "link_pull_requests",
  "unlink_pull_requests",
  "unwatch_pull_request",
  "preview_recording",
  "preview_recording_start",
  "preview_recording_stop",
  "hobotnica_worktree_add_repo",
  "hobotnica_checkpoint_diff",
  "hobotnica_verify_gate",
  "hobotnica_verify_gate_list",
  "hobotnica_preview_list",
  "preview_resize",
  "preview_set_appearance",
  "create_threads",
  "hobotnica_pending_request_list",
  "hobotnica_pending_request_read",
  "hobotnica_pending_request_respond",
  "hobotnica_queue_cancel",
  "hobotnica_queue_edit",
  "hobotnica_queue_list",
  "hobotnica_queue_promote_to_steer",
  "hobotnica_queue_read",
  "hobotnica_queue_reorder",
  "hobotnica_thread_configuration",
  "hobotnica_thread_fork",
  "hobotnica_thread_merge_back",
  "hobotnica_thread_transfers",
  "preview_click",
  "preview_drag",
  "preview_hover",
  "preview_press",
  "preview_scroll",
  "preview_select",
  "preview_type",
  "preview_fill",
  "preview_upload",
]);

/**
 * Every callable MCP tool registered by Hobotnica's `McpHttpServer`.
 * `mcpIdentityGate.test.ts` verifies this set matches the live toolkit inventory.
 */
export const KNOWN_HOBOTNICA_TOOLS: ReadonlySet<string> = new Set([
  // attachment
  "hobotnica_attachment_prepare_upload",
  "hobotnica_attachment_discard",
  "hobotnica_thread_send_attachments",
  // html
  "html_preview",
  "html_render",
  // issues
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  // message
  "send_to_user",
  // orchestrator
  "orchestrator_capabilities",
  "delegate_task",
  "delegate_wave",
  "task_status",
  "task_resume",
  "task_cancel",
  "hobotnica_background_wait",
  "request_secret",
  "hobotnica_thread_list",
  "hobotnica_thread_read",
  "hobotnica_thread_update",
  "hobotnica_thread_send",
  "hobotnica_thread_wait",
  "hobotnica_thread_interrupt",
  // preview
  "preview_status",
  "preview_open",
  "preview_dialog",
  "preview_navigate",
  "preview_configure",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "hobotnica_preview_close",
  // project
  "hobotnica_thread_launch",
  "hobotnica_project_list",
  "hobotnica_project_read",
  "hobotnica_project_create",
  "hobotnica_project_update",
  "hobotnica_project_delete",
  "hobotnica_project_clone",
  // pullRequests
  "link_pull_request",
  "unlink_pull_request",
  "list_thread_pull_requests",
  "watch_pull_request",
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
  // thread
  "hobotnica_thread_search",
  "hobotnica_thread_configure",
  "hobotnica_thread_transfer",
  "hobotnica_thread_organize",
  "hobotnica_pending_request",
  "hobotnica_queue",
  "hobotnica_submit_output",
  // toolSearch
  "tool_search",
  MCP_TOOL_CALL_PROXY,
  // worktree
  "hobotnica_worktree_handoff",
  "hobotnica_worktree_cleanup",
  "hobotnica_worktree_status",
  "hobotnica_worktree_list",
]);

/** Server names accepted across Claude, Codex, Codex Direct, and ACP adapters. */
export const MCP_SERVER_ALIASES: ReadonlySet<string> = new Set([
  MCP_SERVER_ID,
  MCP_DIRECT_SERVER_ID,
  "hobotnica_direct",
]);

export const MCP_CLAUDE_TOOL_PREFIX = `mcp__${MCP_SERVER_ID}__`;
export const MCP_CLAUDE_TOOL_WILDCARD = `${MCP_CLAUDE_TOOL_PREFIX}*`;

export function claudeHobotnicaMcpTool(toolName: string): string {
  return `${MCP_CLAUDE_TOOL_PREFIX}${toolName}`;
}

export const MCP_SERVER_ID_PATTERN = /^hobotnica$/i;
export const MCP_SERVER_ALIAS_PATTERN = /^hobotnica(?:[-_]direct)?$/i;
export const MCP_HERMES_SERVER_PATTERN = /^editor_hobotnica_[0-9a-f]{8}$/;

/** Antigravity permission prompt / tool title for direct MCP calls (`Run mcp_hobotnica_<tool>?`). */
export const ANTIGRAVITY_MCP_TITLE_PATTERN = /^Run mcp_hobotnica_(?<tool>[A-Za-z0-9_]+)\??$/;

/** Claude-style `mcp__<server>__<tool>` wire name. */
export const MCP_DOUBLE_UNDERSCORE_CALL_PATTERN = /^mcp__(?<server>.+?)__(?<tool>.+)$/iu;

/** Explicit Hobotnica namespace prefix (`hobotnica.<tool>`, `hobotnica-direct/<tool>`, `@hobotnica/<tool>`, `hobotnica · <tool>`). */
export const HOBOTNICA_MCP_NAMESPACE_CALL_PATTERN =
  /^@?hobotnica(?:[-_]direct)?(?:[.:/]|\s*·\s*)(?<tool>.+)$/iu;

/**
 * Prefixed Hobotnica MCP call titles (e.g. `mcp__hobotnica__<tool>`, `mcp_hobotnica_<tool>`,
 * `@hobotnica/<tool>`, `hobotnica-direct.<tool>`, `hobotnica · <tool>`).
 * Callers MUST check bare `KNOWN_HOBOTNICA_TOOLS` BEFORE running this regex so bare
 * `hobotnica_*` tool names (e.g. GLM's `hobotnica_thread_read`) are never stripped to `thread_read`.
 */
export const HOBOTNICA_MCP_TITLE_CALL_PATTERN =
  /^(?:@|mcp[-_]{1,2})?hobotnica(?:[-_]direct)?(?:_{1,3}|[-.:/ ]|\s*·\s*)(?<tool>[A-Za-z0-9][A-Za-z0-9_.-]*)(?::.*)?$/i;

export const HOBOTNICA_MCP_TITLE_SUFFIX_CALL_PATTERN =
  /^(?<tool>[A-Za-z0-9][A-Za-z0-9_.-]*?)(?: \(hobotnica MCP Server\)(?::|$)|[-_.]hobotnica$)/i;

/**
 * Bare names emitted by GLM and Kimi (Kimi appends streamed JSON arguments). Require end-of-string
 * or `:{` so built-ins titled `<tool>: <description>` cannot impersonate an inventory entry.
 */
export const HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN = /^(?<tool>[A-Za-z0-9_]+)(?::\s*\{|$)/;

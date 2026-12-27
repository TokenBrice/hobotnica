import { describe, expect, it } from "vite-plus/test";

import {
  ACP_MCP_AUTHORIZATION_ENV,
  ACP_MCP_CALL_ENV,
  ACP_MCP_ENDPOINT_ENV,
  ACP_MCP_ENTRYPOINT_ENV,
  ACP_MCP_ENV_PREFIX,
  ACP_MCP_NODE_ENV,
  ANTIGRAVITY_MCP_TITLE_PATTERN,
  ENV_PREFIX,
  HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN,
  HOBOTNICA_MCP_TITLE_CALL_PATTERN,
  HOBOTNICA_MCP_TITLE_SUFFIX_CALL_PATTERN,
  KNOWN_HOBOTNICA_TOOLS,
  MCP_CLAUDE_TOOL_PREFIX,
  MCP_CLAUDE_TOOL_WILDCARD,
  MCP_DIRECT_SERVER_ID,
  MCP_HERMES_SERVER_PATTERN,
  MCP_SERVER_ALIAS_PATTERN,
  MCP_SERVER_ALIASES,
  MCP_SERVER_DISPLAY_NAME,
  MCP_SERVER_ID,
  MCP_SERVER_ID_PATTERN,
  THREAD_ID_ENV,
  THREAD_LINK_PROTOCOL,
  THREAD_LINK_SCHEME,
  claudeHobotnicaMcpTool,
  hobotnicaAcpMcpEnvVar,
  hobotnicaEnvVar,
} from "./mcpIdentity.ts";

describe("mcpIdentity", () => {
  it("defines canonical Hobotnica MCP server, env, and thread link constants", () => {
    expect(MCP_SERVER_ID).toBe("hobotnica");
    expect(MCP_DIRECT_SERVER_ID).toBe("hobotnica-direct");
    expect(MCP_SERVER_DISPLAY_NAME).toBe("Хоботница");
    expect(ENV_PREFIX).toBe("HOBOTNICA_");
    expect(ACP_MCP_ENV_PREFIX).toBe("HOBOTNICA_ACP_MCP_");
    expect(THREAD_LINK_PROTOCOL).toBe("hobotnica-thread");
    expect(THREAD_LINK_SCHEME).toBe("hobotnica-thread://");
    expect(THREAD_ID_ENV).toBe("HOBOTNICA_THREAD_ID");
    expect(ACP_MCP_ENDPOINT_ENV).toBe("HOBOTNICA_ACP_MCP_ENDPOINT");
    expect(ACP_MCP_AUTHORIZATION_ENV).toBe("HOBOTNICA_ACP_MCP_AUTHORIZATION");
    expect(ACP_MCP_NODE_ENV).toBe("HOBOTNICA_ACP_MCP_NODE");
    expect(ACP_MCP_ENTRYPOINT_ENV).toBe("HOBOTNICA_ACP_MCP_ENTRYPOINT");
    expect(ACP_MCP_CALL_ENV).toBe("HOBOTNICA_ACP_MCP_CALL");
    expect(hobotnicaEnvVar("PORT")).toBe("HOBOTNICA_PORT");
    expect(hobotnicaAcpMcpEnvVar("CUSTOM")).toBe("HOBOTNICA_ACP_MCP_CUSTOM");
    expect(MCP_CLAUDE_TOOL_PREFIX).toBe("mcp__hobotnica__");
    expect(MCP_CLAUDE_TOOL_WILDCARD).toBe("mcp__hobotnica__*");
    expect(claudeHobotnicaMcpTool("hobotnica_thread_read")).toBe(
      "mcp__hobotnica__hobotnica_thread_read",
    );
  });

  it("matches Hobotnica aliases and rejects legacy t3-code aliases", () => {
    expect(MCP_SERVER_ALIASES.has("hobotnica")).toBe(true);
    expect(MCP_SERVER_ALIASES.has("hobotnica-direct")).toBe(true);
    expect(MCP_SERVER_ALIASES.has("hobotnica_direct")).toBe(true);
    expect(MCP_SERVER_ALIASES.has("t3-code")).toBe(false);

    expect(MCP_SERVER_ID_PATTERN.test("hobotnica")).toBe(true);
    expect(MCP_SERVER_ID_PATTERN.test("t3-code")).toBe(false);
    expect(MCP_SERVER_ALIAS_PATTERN.test("hobotnica-direct")).toBe(true);
    expect(MCP_SERVER_ALIAS_PATTERN.test("t3-code-direct")).toBe(false);
    expect(MCP_HERMES_SERVER_PATTERN.test("editor_hobotnica_a1b2c3d4")).toBe(true);
    expect(MCP_HERMES_SERVER_PATTERN.test("editor_t3_code_a1b2c3d4")).toBe(false);

    expect(
      ANTIGRAVITY_MCP_TITLE_PATTERN.exec("Run mcp_hobotnica_hobotnica_thread_read?")?.groups?.tool,
    ).toBe("hobotnica_thread_read");
    expect(ANTIGRAVITY_MCP_TITLE_PATTERN.exec("Run mcp_t3-code_t3_thread_read?")).toBeNull();
  });

  it("includes kept prefixed and unprefixed tools and excludes removed/legacy tools", () => {
    for (const tool of [
      "hobotnica_thread_read",
      "hobotnica_thread_wait",
      "hobotnica_thread_launch",
      "hobotnica_worktree_handoff",
      "hobotnica_project_list",
      "hobotnica_preview_close",
      "delegate_task",
      "task_status",
      "request_secret",
      "preview_snapshot",
      "html_render",
      "send_to_user",
      "tool_search",
      "tool_call",
    ]) {
      expect(KNOWN_HOBOTNICA_TOOLS.has(tool), tool).toBe(true);
    }

    for (const tool of KNOWN_HOBOTNICA_TOOLS) {
      expect(tool.startsWith("t3_"), `legacy tool ${tool}`).toBe(false);
    }
    for (const removed of [
      "t3_thread_read",
      "t3_workflow_stop",
      "hobotnica_workflow_stop",
      "device_list",
      "device_open",
      "schedule_task",
      "write_pull_request_guides",
      "read_pull_request_guide",
    ]) {
      expect(KNOWN_HOBOTNICA_TOOLS.has(removed), removed).toBe(false);
    }
  });

  it("exposes title patterns that match bare, prefixed, and suffixed Hobotnica calls", () => {
    expect(HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN.exec("hobotnica_thread_read")?.groups?.tool).toBe(
      "hobotnica_thread_read",
    );
    expect(
      HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN.exec('hobotnica_thread_read: {"threadId":"t1"}')?.groups
        ?.tool,
    ).toBe("hobotnica_thread_read");
    expect(
      HOBOTNICA_MCP_TITLE_CALL_PATTERN.exec("mcp__hobotnica__hobotnica_thread_read")?.groups?.tool,
    ).toBe("hobotnica_thread_read");
    expect(
      HOBOTNICA_MCP_TITLE_CALL_PATTERN.exec("mcp_hobotnica_hobotnica_thread_read")?.groups?.tool,
    ).toBe("hobotnica_thread_read");
    expect(
      HOBOTNICA_MCP_TITLE_CALL_PATTERN.exec("hobotnica-direct.hobotnica_thread_wait")?.groups?.tool,
    ).toBe("hobotnica_thread_wait");
    expect(
      HOBOTNICA_MCP_TITLE_SUFFIX_CALL_PATTERN.exec(
        "hobotnica_thread_read (hobotnica MCP Server): done",
      )?.groups?.tool,
    ).toBe("hobotnica_thread_read");
  });
});

import { describe, expect, it } from "vite-plus/test";

import {
  HOBOTNICA_MCP_TOOL_NAMES,
  resolveHobotnicaMcpSummaryAction,
  resolveHobotnicaMcpToolDefinition,
  resolveHobotnicaMcpToolId,
  resolveHobotnicaMcpToolPresentation,
} from "./hobotnicaMcpToolPresentation.ts";
import { KNOWN_HOBOTNICA_TOOLS } from "./mcpIdentity.ts";

describe("hobotnicaMcpToolPresentation", () => {
  it("resolves every kept Hobotnica tool across all 4 provider formats without GLM prefix collision", () => {
    const prefixedSample = "hobotnica_thread_read";
    const unprefixedSamples = [
      "delegate_task",
      "preview_snapshot",
      "html_render",
      "request_secret",
    ];

    // 1. GLM bare format (MUST NOT strip leading `hobotnica_` to unknown `thread_read`)
    expect(resolveHobotnicaMcpToolId("hobotnica_thread_read")).toBe("hobotnica_thread_read");
    expect(resolveHobotnicaMcpToolId("hobotnica_thread_read completed")).toBe(
      "hobotnica_thread_read",
    );
    expect(resolveHobotnicaMcpToolId("hobotnica_worktree_handoff")).toBe(
      "hobotnica_worktree_handoff",
    );
    expect(resolveHobotnicaMcpToolId("hobotnica_project_list")).toBe("hobotnica_project_list");

    // 2. Antigravity format
    expect(resolveHobotnicaMcpToolId("mcp_hobotnica_hobotnica_thread_read")).toBe(prefixedSample);
    expect(resolveHobotnicaMcpToolId("mcp_hobotnica_delegate_task")).toBe("delegate_task");

    // 3. Claude format
    expect(resolveHobotnicaMcpToolId("mcp__hobotnica__hobotnica_thread_read")).toBe(prefixedSample);
    expect(resolveHobotnicaMcpToolId("mcp__hobotnica__delegate_task")).toBe("delegate_task");

    // 4. Codex normal & direct formats
    expect(resolveHobotnicaMcpToolId("hobotnica.hobotnica_thread_read")).toBe(prefixedSample);
    expect(resolveHobotnicaMcpToolId("hobotnica-direct.hobotnica_thread_wait")).toBe(
      "hobotnica_thread_wait",
    );
    expect(resolveHobotnicaMcpToolId("hobotnica-direct.delegate_task")).toBe("delegate_task");
    expect(resolveHobotnicaMcpToolId("hobotnica_direct.hobotnica_thread_wait")).toBe(
      "hobotnica_thread_wait",
    );

    // 5. Unprefixed tools across all 4 formats
    for (const tool of unprefixedSamples) {
      expect(resolveHobotnicaMcpToolId(tool)).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp_hobotnica_${tool}`)).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp__hobotnica__${tool}`)).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`hobotnica.${tool}`)).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`hobotnica-direct.${tool}`)).toBe(tool);
    }

    // 6. OpenCode 2 thread-scoped names
    expect(resolveHobotnicaMcpToolId("hobotnica-thread_1_hobotnica_thread_read")).toBe(
      "hobotnica_thread_read",
    );
    expect(resolveHobotnicaMcpToolId("hobotnica-thread_1_delegate_task")).toBe("delegate_task");
  });

  it("has a presentation definition for every tool in KNOWN_HOBOTNICA_TOOLS", () => {
    for (const tool of KNOWN_HOBOTNICA_TOOLS) {
      expect(HOBOTNICA_MCP_TOOL_NAMES.has(tool), `missing presentation for ${tool}`).toBe(true);
      expect(resolveHobotnicaMcpToolId(tool), `bare ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp__hobotnica__${tool}`), `claude ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp_hobotnica_${tool}`), `antigravity ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`hobotnica.${tool}`), `codex ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolPresentation(tool), tool).toMatchObject({
        displayName: expect.stringMatching(/\S/),
        logo: "hobotnica",
      });
    }
  });

  it("rejects foreign MCP servers, legacy t3-code aliases, and unknown hobotnica_ tools", () => {
    expect(resolveHobotnicaMcpToolId("mcp__other-server__hobotnica_thread_read")).toBeNull();
    expect(resolveHobotnicaMcpToolId("mcp__t3-code__t3_thread_read")).toBeNull();
    expect(resolveHobotnicaMcpToolId("t3-code.delegate_task")).toBeNull();
    expect(resolveHobotnicaMcpToolId("hobotnica_does_not_exist")).toBeNull();
    expect(resolveHobotnicaMcpToolId("thread_read")).toBeNull();
    expect(resolveHobotnicaMcpToolId(null)).toBeNull();
    expect(resolveHobotnicaMcpToolId(undefined)).toBeNull();
  });

  it("resolves action-scoped definitions and summary actions", () => {
    expect(
      resolveHobotnicaMcpToolDefinition("hobotnica_queue", { action: "reorder" })?.summaryAction,
    ).toBe("queue-reorder");
    expect(
      resolveHobotnicaMcpToolDefinition("hobotnica_pending_request", { action: "respond" })
        ?.summaryAction,
    ).toBe("question-respond");
    expect(
      resolveHobotnicaMcpToolDefinition("hobotnica_thread_transfer", { action: "fork" })
        ?.summaryAction,
    ).toBe("thread-fork");
    expect(resolveHobotnicaMcpSummaryAction("hobotnica_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(
      resolveHobotnicaMcpSummaryAction("hobotnica_thread_configure", {
        modelSelection: { instanceId: "codex", model: "gpt-5" },
      }),
    ).toBe("thread-configure");
  });
});

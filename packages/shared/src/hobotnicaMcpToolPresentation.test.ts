import { describe, expect, it } from "vite-plus/test";

import {
  resolveHobotnicaMcpToolDefinition,
  resolveHobotnicaMcpToolId,
  resolveHobotnicaMcpToolLabel,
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
      expect(resolveHobotnicaMcpToolId(tool), `bare ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp__hobotnica__${tool}`), `claude ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`mcp_hobotnica_${tool}`), `antigravity ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolId(`hobotnica.${tool}`), `codex ${tool}`).toBe(tool);
      expect(resolveHobotnicaMcpToolDefinition(tool), tool).toMatchObject({
        displayName: expect.stringMatching(/\S/),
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

  it("presents Antigravity permission prompts as tool activity", () => {
    const name = "Run mcp_hobotnica_preview_open?";
    expect(resolveHobotnicaMcpToolId(name)).toBe("preview_open");
    expect(resolveHobotnicaMcpToolLabel(name, undefined, "pending")).toBe("Opening preview page");
  });

  it("humanizes unknown tools with an explicit Hobotnica namespace", () => {
    expect(resolveHobotnicaMcpToolLabel("@hobotnica/preview_custom_action")).toBe(
      "Preview custom action",
    );
    expect(resolveHobotnicaMcpToolLabel("hobotnica_preview_custom_action")).toBeNull();
    expect(resolveHobotnicaMcpToolLabel("mcp__other-server__preview_custom_action")).toBeNull();
  });

  it("resolves action-scoped definitions", () => {
    expect(resolveHobotnicaMcpToolDefinition("hobotnica_queue", { action: "reorder" })).toEqual(
      resolveHobotnicaMcpToolDefinition("hobotnica_queue_reorder"),
    );
    expect(
      resolveHobotnicaMcpToolDefinition("hobotnica_thread_transfer", { action: "fork" }),
    ).toEqual(resolveHobotnicaMcpToolDefinition("hobotnica_thread_fork"));
    expect(
      resolveHobotnicaMcpToolLabel(
        "@hobotnica/watch_pull_request",
        '{"action":"unwatch"}',
        "completed",
      ),
    ).toBe("Stopped watching pull request");
    expect(resolveHobotnicaMcpToolLabel("hobotnica_thread_configure", "{}", "completed")).toBe(
      "Read thread configuration",
    );
    expect(
      resolveHobotnicaMcpToolLabel("hobotnica_thread_configure", { modelSelection: {} }, "running"),
    ).toBe("Updating thread model settings");
  });

  it("preserves Cockpit timeline copy across statuses", () => {
    const cases: ReadonlyArray<readonly [string, readonly [string, string, string]]> = [
      [
        "task_status",
        [
          "Check delegated task status",
          "Checking delegated task status",
          "Checked delegated task status",
        ],
      ],
      [
        "task_cancel",
        ["Cancel delegated task", "Canceling delegated task", "Canceled delegated task"],
      ],
      [
        "hobotnica_thread_interrupt",
        ["Interrupt thread", "Interrupting thread", "Interrupted thread"],
      ],
      [
        "hobotnica_verify_gate",
        ["Run verification gate", "Running verification gate", "Ran verification gate"],
      ],
      [
        "preview_snapshot",
        ["Snapshot preview page", "Taking preview snapshot", "Took preview snapshot"],
      ],
      [
        "preview_click",
        ["Click in preview browser", "Clicking in preview browser", "Clicked in preview browser"],
      ],
      ["preview_recording", ["Record preview", "Recording preview", "Updated preview recording"]],
      [
        "preview_recording_stop",
        ["Stop preview recording", "Stopping preview recording", "Stopped preview recording"],
      ],
      [
        "unlink_pull_requests",
        ["Unlink pull requests", "Unlinking pull requests", "Unlinked pull requests"],
      ],
      [
        "pull_request_respond",
        ["Respond on pull request", "Responding on pull request", "Responded on pull request"],
      ],
      ["set_issue_state", ["Change issue state", "Changing issue state", "Changed issue state"]],
      ["tool_search", ["Search tools", "Searching tools", "Searched tools"]],
      ["tool_call", ["Call tool", "Calling tool", "Called tool"]],
    ];
    for (const [tool, [idle, running, completed]] of cases) {
      expect(resolveHobotnicaMcpToolLabel(tool, undefined, "failed"), `${tool} idle`).toBe(idle);
      expect(resolveHobotnicaMcpToolLabel(tool, undefined, "running"), `${tool} running`).toBe(
        running,
      );
      expect(resolveHobotnicaMcpToolLabel(tool, undefined, "completed"), `${tool} completed`).toBe(
        completed,
      );
    }
  });
});

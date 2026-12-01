import { ProviderInstanceId } from "@hobotnica/contracts";
import { hobotnicaAcpPromptWithInstructions } from "@hobotnica/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import { MCP_SERVER_ID } from "@hobotnica/shared/mcpIdentity";
import { Tool } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import { HtmlToolkit } from "../mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../mcp/toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "../mcp/toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "../mcp/toolkits/worktree/tools.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

const CORE_ORCHESTRATION_TOKENS = [
  "orchestrator_capabilities",
  "delegate_task",
  "Don't poll it",
  "request_secret",
  "preview_",
  "html_preview",
  "html_render",
  "hobotnica_thread_read",
] as const;

const CHILD_CONSTRAINT_TOKENS = ["Start no subagents unless your task says to."] as const;

const FORBIDDEN_LEGACY_TOKENS = [
  "t3-code",
  "T3 Code",
  "t3_",
  "T3_ACP_MCP",
  "T3CODE_",
  "t3-thread://",
  "device_open",
  "schedule_task",
  "write_pull_request_guide",
  "read_pull_request_guide",
] as const;

const SERVER_MCP_TOOLKITS = [
  AttachmentToolkit,
  HtmlToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewControlsToolkit,
  PreviewToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  ThreadToolkit,
  ToolSearchToolkit,
  WorktreeToolkit,
] as const;

describe("AgentInstructionsSmoke", () => {
  it("advertises optional output schemas for direct tasks, wave seats, and synthesis", () => {
    const direct = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_task);
    const wave = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_wave);
    const field = { outputSchema: { type: "object", description: "JSON Schema for the result." } };
    expect(direct.properties).toMatchObject(field);
    expect(direct.required).not.toContain("outputSchema");
    expect(wave.properties).toMatchObject({
      tasks: { items: { properties: field } },
      synthesis: {
        description: "One synthesis task after the primary seats settle.",
        properties: { outputSchema: { type: "object" } },
        required: ["task", "startPolicy"],
      },
    });
    expect(wave.required).not.toContain("synthesis");
    expect(wave.required).toContain("clientRequestId");
    expect(advertisedJsonSchema(OrchestratorToolkit.tools.task_resume).required).toContain(
      "clientRequestId",
    );
  });

  it("advertises MCP project fields and keeps environment routing", () => {
    const create = advertisedJsonSchema(ProjectToolkit.tools.hobotnica_project_create).properties;
    expect(create).toHaveProperty("environmentId");
    expect(create).not.toHaveProperty("defaultModelSelection");
    const update = advertisedJsonSchema(ProjectToolkit.tools.hobotnica_project_update).properties;
    expect(update).toHaveProperty("environmentId");
    expect(update).toHaveProperty("defaultModelSelection");
    for (const field of ["projectIcon", "faviconPath", "pinned"]) {
      expect(update).not.toHaveProperty(field);
    }
  });

  it("assembles Claude, Codex, and ACP instructions with Hobotnica identity and zero legacy tokens", () => {
    const { systemPrompt } = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "instructions-smoke",
      resume: false,
      cwd: null,
      browserToolsAvailable: true,
      mcpServers: { [MCP_SERVER_ID]: { type: "http", url: "http://127.0.0.1/mcp" } },
    });
    const claudeText =
      typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";

    const codexEntries = Object.values(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
        { browser: true },
      ),
    );
    for (const entry of codexEntries) {
      expect(entry.value.trim().length).toBeGreaterThan(0);
      expect(Buffer.byteLength(entry.value, "utf8")).toBeLessThanOrEqual(
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
    const codexText = codexEntries.map((entry) => entry.value).join("\n\n");

    const delegatedReviewPrompt = taskPrompt({
      task: "Review PR #42 and report status.",
      role: "review",
    });
    expect(delegatedReviewPrompt).toBe(
      "Act as the review sub-agent for this task.\n\nReview PR #42 and report status.",
    );
    expect(taskPrompt({ task: "Run tests.", role: "general" })).toBe("Run tests.");

    const acpText = hobotnicaAcpPromptWithInstructions({
      prompt: `${buildRuntimeInstructions({ harness: "ACP", model: "acp-model" })}\n\n${delegatedReviewPrompt}`,
      state: {
        interactionMode: "default",
        hasHobotnicaMcp: true,
        browserToolsAvailable: true,
        mcpFallback: "powershell",
      },
    });

    expect(claudeText).toContain("send_to_user");
    expect(claudeText).toContain("hobotnica_background_wait");
    expect(acpText).toContain("HOBOTNICA_ACP_MCP_CALL");
    for (const [label, text] of [
      ["claude", claudeText],
      ["codex", codexText],
      ["acp", acpText],
    ] as const) {
      expect(text.trim().length, label).toBeGreaterThan(0);
      for (const token of [...CORE_ORCHESTRATION_TOKENS, ...CHILD_CONSTRAINT_TOKENS]) {
        expect(text, `${label} missing ${token}`).toContain(token);
      }
      for (const forbidden of FORBIDDEN_LEGACY_TOKENS) {
        expect(text, `${label} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("advertises every MCP tool with a non-empty Hobotnica description and valid JSON Schema", () => {
    const tools: ReadonlyArray<Tool.Any> = SERVER_MCP_TOOLKITS.flatMap(
      (toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools),
    );
    const seen = new Set<string>();

    for (const tool of tools) {
      expect(tool.name.trim().length).toBeGreaterThan(0);
      expect(tool.name.startsWith("t3_"), `legacy tool name ${tool.name}`).toBe(false);
      expect(seen.has(tool.name), `duplicate tool ${tool.name}`).toBe(false);
      seen.add(tool.name);

      const description = Tool.getDescription(tool) ?? "";
      expect(description.trim().length, `empty description for ${tool.name}`).toBeGreaterThan(0);
      for (const forbidden of FORBIDDEN_LEGACY_TOKENS) {
        expect(description, `${tool.name} description contains ${forbidden}`).not.toContain(
          forbidden,
        );
      }

      const schema = advertisedJsonSchema(tool);
      expect(schema.type, tool.name).toBe("object");
      if (schema.properties !== undefined) {
        expect(typeof schema.properties, tool.name).toBe("object");
        expect(schema.properties, tool.name).not.toBeNull();
        expect(Array.isArray(schema.properties), tool.name).toBe(false);
      }
      if (schema.required !== undefined) {
        expect(Array.isArray(schema.required), tool.name).toBe(true);
      }
      expect(JSON.parse(JSON.stringify(schema)), tool.name).toEqual(schema);
    }

    for (const requiredTool of [
      "orchestrator_capabilities",
      "delegate_task",
      "request_secret",
      "send_to_user",
      "preview_status",
      "html_preview",
      "html_render",
      "hobotnica_thread_read",
      "hobotnica_thread_launch",
      "hobotnica_worktree_handoff",
    ]) {
      expect(seen.has(requiredTool), `missing tool ${requiredTool}`).toBe(true);
    }
  });
});

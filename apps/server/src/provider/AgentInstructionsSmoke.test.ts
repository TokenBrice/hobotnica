import { type OrchestrationV2ChiefOfStaffScope, ProviderInstanceId } from "@hobotnica/contracts";
import {
  chiefOfStaffOrchestrationSection,
  hobotnicaAcpPromptWithInstructions,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import { MCP_SERVER_ID } from "@hobotnica/shared/mcpIdentity";
import { Tool } from "effect/ai";
import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "vite-plus/test";

import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { SERVER_MCP_TOOLKITS } from "../mcp/McpHttpServer.testkit.ts";
import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { WorktreeToolkit } from "../mcp/toolkits/worktree/tools.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/claudeQueryOptions.ts";
import { CLAUDE_PROVIDER } from "../orchestration-v2/Adapters/claudeIdentity.ts";
import { ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS } from "./acp/AntigravityAcpSupport.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "./CodexDeveloperInstructions.testkit.ts";

const CORE_ORCHESTRATION_TOKENS = [
  "orchestrator_capabilities",
  "delegate_task",
  "delegate_wave",
  "sharedContext",
  "seatBriefs",
  "Don't poll it",
  "request_secret",
  "preview_",
  "html_preview",
  "html_render",
  "hobotnica_thread_read",
] as const;

const CHILD_CONSTRAINT_TOKENS = [
  "Start no subagents unless your task says to.",
  'Concurrent child edits need `isolation:"worktree"`.',
  "Never call a push, merge or release shipped while CI is still running.",
] as const;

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

const findAdvertisedPropertyPaths = (
  node: unknown,
  propertyName: string,
  prefix = "",
  seen = new Set<object>(),
): Array<string> => {
  if (!Predicate.isObject(node) || seen.has(node)) return [];
  seen.add(node);
  const paths: Array<string> = [];
  if (Array.isArray(node)) {
    for (const item of node) {
      paths.push(...findAdvertisedPropertyPaths(item, propertyName, prefix, seen));
    }
    return paths;
  }
  const properties = node.properties;
  if (Predicate.isObject(properties) && !Array.isArray(properties)) {
    for (const [key, value] of Object.entries(properties)) {
      const nextPrefix = prefix === "" ? key : `${prefix}.${key}`;
      if (key === propertyName) paths.push(nextPrefix);
      paths.push(...findAdvertisedPropertyPaths(value, propertyName, nextPrefix, seen));
    }
  }
  for (const branch of ["items", "additionalProperties", "anyOf", "oneOf", "allOf"] as const) {
    paths.push(...findAdvertisedPropertyPaths(node[branch], propertyName, prefix, seen));
  }
  for (const defsKey of ["$defs", "definitions"] as const) {
    const defs = node[defsKey];
    if (Predicate.isObject(defs) && !Array.isArray(defs)) {
      for (const [defName, value] of Object.entries(defs)) {
        paths.push(
          ...findAdvertisedPropertyPaths(
            value,
            propertyName,
            prefix === "" ? `$defs.${defName}` : `${prefix}.$defs.${defName}`,
            seen,
          ),
        );
      }
    }
  }
  return paths;
};

describe("AgentInstructionsSmoke", () => {
  it("advertises optional output schemas for direct tasks and wave seats", () => {
    const direct = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_task);
    const wave = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_wave);
    const outputSchema = { anyOf: [{ type: "object" }, { type: "boolean" }] };
    expect(direct.properties).toMatchObject({
      outputSchema: {
        ...outputSchema,
        description:
          'JSON Schema for the result. The child submits with hobotnica_submit_output; the value returns as structuredResult (16,000-byte cap). role "review" implies a verdict schema unless this is false (no structured result).',
      },
    });
    expect(direct.required).not.toContain("outputSchema");
    // Seats are delegate_task inputs, so they reuse its documented fields without repeating the essays.
    expect(wave.properties).toMatchObject({
      tasks: { items: { properties: { outputSchema } } },
    });
    expect(wave.properties).not.toHaveProperty("synthesis");
    expect(wave.required ?? []).not.toContain("clientRequestId");
    expect(advertisedJsonSchema(OrchestratorToolkit.tools.task_resume).required).toContain(
      "clientRequestId",
    );
  });

  it("describes worktree isolation once, on delegate_task", () => {
    const descriptionOf = (schema: unknown, path: ReadonlyArray<string>): unknown => {
      let node: unknown = schema;
      for (const key of path) node = Predicate.isObject(node) ? node[key] : undefined;
      return Predicate.isObject(node) ? node.description : undefined;
    };
    const direct = descriptionOf(advertisedJsonSchema(OrchestratorToolkit.tools.delegate_task), [
      "properties",
      "isolation",
    ]);
    const wave = descriptionOf(advertisedJsonSchema(OrchestratorToolkit.tools.delegate_wave), [
      "properties",
      "tasks",
      "items",
      "properties",
      "isolation",
    ]);
    expect(direct).toContain("in-worktree paths");
    expect(direct).toContain("setup script");
    expect(wave).toBeUndefined();
  });

  it("advertises threadId, taskIds, and waveId on worktree cleanup, requiring none", () => {
    const cleanup = advertisedJsonSchema(WorktreeToolkit.tools.hobotnica_worktree_cleanup);
    expect(cleanup.properties).toHaveProperty("threadId");
    expect(cleanup.properties).toHaveProperty("taskIds");
    expect(cleanup.properties).toHaveProperty("waveId");
    expect(cleanup.required ?? []).not.toContain("threadId");
    expect(cleanup.required ?? []).not.toContain("taskIds");
    expect(cleanup.required ?? []).not.toContain("waveId");
    // A kept row can follow a partial removal, so the text sends the caller to the result.
    expect(WorktreeToolkit.tools.hobotnica_worktree_cleanup.description).toContain(
      "A kept row means cleanup was blocked; its result lists what was removed.",
    );
  });

  it("advertises MCP project fields and no tool that routes to another environment", () => {
    const create = advertisedJsonSchema(ProjectToolkit.tools.hobotnica_project_create).properties;
    expect(create).not.toHaveProperty("defaultModelSelection");
    const update = advertisedJsonSchema(ProjectToolkit.tools.hobotnica_project_update).properties;
    expect(update).toHaveProperty("defaultModelSelection");
    // The server refuses an argument no tool advertises, so a foreign environment never runs here.
    const environmentIdPaths = SERVER_MCP_TOOLKITS.flatMap((toolkit) =>
      Object.values<Tool.Any>(toolkit.tools).flatMap((tool) =>
        findAdvertisedPropertyPaths(advertisedJsonSchema(tool), "environmentId").map(
          (path) => `${tool.name}.${path}`,
        ),
      ),
    );
    expect(environmentIdPaths).toEqual([]);
    const delegateProperties = advertisedJsonSchema(
      OrchestratorToolkit.tools.delegate_task,
    ).properties;
    const delegateTarget = Predicate.isObject(delegateProperties)
      ? delegateProperties.target
      : undefined;
    expect(findAdvertisedPropertyPaths(delegateTarget, "environmentId")).toEqual([]);
    expect(findAdvertisedPropertyPaths(delegateTarget, "projectId")).toEqual([]);
    const waveSchema = advertisedJsonSchema(OrchestratorToolkit.tools.delegate_wave);
    expect(findAdvertisedPropertyPaths(waveSchema, "environmentId")).toEqual([]);
    expect(findAdvertisedPropertyPaths(waveSchema, "projectId")).toEqual([]);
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
      for (const token of CORE_ORCHESTRATION_TOKENS) {
        expect(text, `${label} missing ${token}`).toContain(token);
      }
      for (const forbidden of FORBIDDEN_LEGACY_TOKENS) {
        expect(text, `${label} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }

    const claudeChildOptions = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "instructions-smoke-child",
      resume: false,
      cwd: null,
      subagent: true,
      mcpServers: { [MCP_SERVER_ID]: { type: "http", url: "http://127.0.0.1/mcp" } },
    });
    const claudeChildText =
      typeof claudeChildOptions.systemPrompt === "object" &&
      "append" in claudeChildOptions.systemPrompt
        ? claudeChildOptions.systemPrompt.append
        : "";
    const codexChildText = Object.values(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high", subagent: true },
        { browser: false },
      ),
    )
      .map((entry) => entry.value)
      .join("\n\n");
    const acpChildText = hobotnicaAcpPromptWithInstructions({
      prompt: delegatedReviewPrompt,
      state: {
        interactionMode: "default",
        hasHobotnicaMcp: true,
        subagent: true,
        mcpFallback: "none",
      },
    });
    for (const [label, text] of [
      ["claude-child", claudeChildText],
      ["codex-child", codexChildText],
      ["acp-child", acpChildText],
    ] as const) {
      for (const token of [
        ...CHILD_CONSTRAINT_TOKENS,
        "hobotnica_thread_read",
        "request_secret",
        "html_preview",
        "html_render",
      ]) {
        expect(text, `${label} missing ${token}`).toContain(token);
      }
      for (const forbidden of [
        ...FORBIDDEN_LEGACY_TOKENS,
        "hobotnica_thread_organize",
        "hobotnica_thread_transfer",
        "delegate_wave",
        "wakeGroup",
      ]) {
        expect(text, `${label} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("gives each Chief of Staff scope its own section in Claude, Codex and ACP, and subagents none", () => {
    const assemble = (input: {
      readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope;
      readonly subagent?: boolean;
    }) => {
      const { systemPrompt } = makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
          model: "claude-opus-5-5",
        },
        nativeThreadId: "instructions-smoke-chief-of-staff",
        resume: false,
        cwd: null,
        mcpServers: { [MCP_SERVER_ID]: { type: "http", url: "http://127.0.0.1/mcp" } },
        ...input,
      });
      return {
        claude:
          typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "",
        codex: Object.values(
          buildCodexAdditionalContext(
            { model: "gpt-6.1-sol", subagent: input.subagent },
            { browser: false },
            input.chiefOfStaffScope,
          ),
        )
          .map((entry) => entry.value)
          .join("\n\n"),
        acp: hobotnicaAcpPromptWithInstructions({
          prompt: "Go.",
          state: { interactionMode: "default", hasHobotnicaMcp: true, ...input },
        }),
      };
    };
    const registered = new Set(
      SERVER_MCP_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools)),
    );
    const plain = assemble({});
    for (const chiefOfStaffScope of ["project", "global"] as const) {
      const section = chiefOfStaffOrchestrationSection(chiefOfStaffScope);
      const other = chiefOfStaffOrchestrationSection(
        chiefOfStaffScope === "project" ? "global" : "project",
      );
      const chief = assemble({ chiefOfStaffScope });
      for (const driver of ["claude", "codex", "acp"] as const) {
        expect(plain[driver], driver).not.toContain("Chief of Staff");
        expect(chief[driver], driver).toContain(section);
        expect(chief[driver], driver).not.toContain(other);
        // Removing the section leaves exactly what an ordinary thread gets.
        expect(chief[driver].replace(section, "").replace(/\n+/g, "\n"), driver).toBe(
          plain[driver].replace(/\n+/g, "\n"),
        );
      }
      expect(assemble({ chiefOfStaffScope, subagent: true })).toEqual(assemble({ subagent: true }));

      const names = [...section.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)]
        .map(([, name]) => name!)
        .filter((name) => name !== "user_input");
      expect(names).toContain("hobotnica_thread_launch");
      expect(names).not.toContain("tool_search");
      expect(section).toContain('`mode: "queue"` for new missions');
      expect(section).toContain("Omit `mode`");
      if (chiefOfStaffScope === "global") {
        expect(section).toContain("{ allProjects: true, chiefOfStaffOnly: true }");
        // The default page holds ten threads.
        expect(section).toContain("follow `nextCursor` if set");
        expect(names).toContain("hobotnica_thread_read");
      } else {
        expect(section).toContain("Omit `workspaceStrategy`");
      }
      for (const name of names) expect(registered.has(name), name).toBe(true);
      for (const forbidden of FORBIDDEN_LEGACY_TOKENS) expect(section).not.toContain(forbidden);
    }
  });

  it("switches ACP instructions when effective workspace access changes", () => {
    const writable = {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      browserToolsAvailable: true,
    } as const;
    const readOnly = { ...writable, readOnly: true };
    const prompt = "Review this change.";
    const review = hobotnicaAcpPromptWithInstructions({
      prompt,
      state: readOnly,
      previousState: writable,
    });
    const runtime = buildRuntimeInstructions({
      harness: "ACP",
      subagent: true,
      runtimePolicy: {
        cwd: "/work",
        workspaceAccess: "read_only",
        workspace: {
          folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    expect(runtime).toContain("/work/api");
    expect(runtime).toContain("PR <full URL>");
    expect(runtime).not.toMatch(/link_pull_request|link_issue|ci_rerun|commit each/);
    expect(review).toContain("read-only");
    expect(review).toContain("hobotnica_submit_output");
    expect(review).toContain("send_to_user");
    for (const name of [
      "delegate_task",
      "request_secret",
      "preview_open",
      "html_render",
      "hobotnica_thread_organize",
    ]) {
      expect(review).not.toContain(name);
    }
    expect(
      hobotnicaAcpPromptWithInstructions({ prompt, state: writable, previousState: readOnly }),
    ).toContain("delegate_task");
  });

  it("keeps legacy tokens out of the Antigravity native tool instructions", () => {
    expect(ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS.trim().length).toBeGreaterThan(0);
    for (const forbidden of FORBIDDEN_LEGACY_TOKENS) {
      expect(ANTIGRAVITY_NATIVE_TOOL_INSTRUCTIONS, `must not contain ${forbidden}`).not.toContain(
        forbidden,
      );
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

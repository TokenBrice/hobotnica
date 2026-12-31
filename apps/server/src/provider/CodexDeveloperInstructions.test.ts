import * as NodeAssert from "node:assert/strict";

import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  CHIEF_OF_STAFF_REVOKED_SECTION,
  chiefOfStaffOrchestrationSection,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "./CodexDeveloperInstructions.testkit.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([undefined, { browser: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("hobotnica_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("foreground native child only with your provider"));
    NodeAssert.ok(orchestration.includes("use spawn_agent and wait"));
    NodeAssert.ok(orchestration.includes("delegate_task is outside Code Mode ALL_TOOLS"));
    NodeAssert.ok(!orchestration.includes("run_in_background"));
    NodeAssert.ok(
      orchestration.includes("Every new delegate review or re-check is a new `delegate_task`"),
    );
    NodeAssert.ok(orchestration.includes("never a `hobotnica_thread_send`"));
    NodeAssert.ok(!orchestration.includes("inheritedOptions"));
    NodeAssert.ok(!orchestration.includes("Prefer native"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
  });

  it("emits lean child instructions for delegated subagents without parent-only tools", () => {
    const childContext = buildCodexAdditionalContext({ model: "gpt-6.1-sol", subagent: true });
    const entries = Object.entries(childContext).filter(([key]) =>
      key.startsWith("hobotnica_orchestration_"),
    );
    NodeAssert.equal(entries.length, 1);
    const childText = entries.map(([, entry]) => entry.value).join("\n");
    NodeAssert.ok(childText.includes("Start no subagents unless your task says to."));
    NodeAssert.ok(childText.includes("hobotnica_thread_read"));
    NodeAssert.ok(childText.includes("request_secret"));
    NodeAssert.ok(!childText.includes("spawn_agent"));
    NodeAssert.ok(!childText.includes("delegate_task"));
    NodeAssert.ok(!childText.includes("hobotnica_thread_organize"));
    NodeAssert.ok(!childText.includes("hobotnica_thread_transfer"));
  });
});

describe("Codex Chief of Staff context", () => {
  it.each(["project", "global"] as const)("adds the %s section as its own entry", (scope) => {
    const runtime = { model: "gpt-6.1-sol" };
    const { hobotnica_orchestration_04: chief, ...ordinary } = buildCodexAdditionalContext(
      runtime,
      true,
      scope,
    );
    NodeAssert.equal(chief?.value, chiefOfStaffOrchestrationSection(scope));
    NodeAssert.ok(
      Buffer.byteLength(chief.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );
    NodeAssert.deepEqual(ordinary, buildCodexAdditionalContext(runtime));

    const child = { ...runtime, subagent: true };
    NodeAssert.deepEqual(
      buildCodexAdditionalContext(child, true, scope),
      buildCodexAdditionalContext(child),
    );
  });

  it("revokes a lost role in place of its section", () => {
    const runtime = { model: "gpt-6.1-sol" };
    const { hobotnica_orchestration_04: notice, ...ordinary } = buildCodexAdditionalContext(
      runtime,
      true,
      "revoked",
    );
    NodeAssert.equal(notice?.value, CHIEF_OF_STAFF_REVOKED_SECTION);
    NodeAssert.ok(notice.value.includes("no longer a Chief of Staff"));
    NodeAssert.ok(notice.value.includes("do not call `hobotnica_thread_launch`"));
    NodeAssert.deepEqual(ordinary, buildCodexAdditionalContext(runtime));
  });
});

describe("Codex browser tool context", () => {
  it("adds the shared browser block only when the session holds browser access", () => {
    const tools = (browser: boolean) =>
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser }).hobotnica_tools?.value ??
      "";

    NodeAssert.ok(tools(true).includes(HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!tools(true).includes("ToolSearch"));
    NodeAssert.ok(!tools(false).includes("preview_open"));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).hobotnica_runtime!.value;
}

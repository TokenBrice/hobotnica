import { assert, describe, it } from "@effect/vitest";

import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  HOBOTNICA_ORCHESTRATION_INSTRUCTIONS,
  HOBOTNICA_ORCHESTRATION_SECTIONS,
  hobotnicaAcpPromptWithInstructions,
  hobotnicaOrchestrationPrompt,
  hobotnicaOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Hobotnica orchestration instructions", () => {
  it("uses Hobotnica identity and hobotnica_* tool names without deleted tool references", () => {
    const combined = [
      HOBOTNICA_ORCHESTRATION_INSTRUCTIONS,
      HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
      ...HOBOTNICA_ORCHESTRATION_SECTIONS,
    ].join("\n\n");

    for (const required of [
      "Hobotnica",
      "Users create top-level threads; agents NEVER create top-level threads",
      'hobotnica_thread_transfer(action:"fork")',
      "never use `fork` to run parallel or delegated work",
      "parallel delegates use `delegate_wave`",
      "the same `wakeGroup`",
      "Never call a push, merge or release shipped while CI is still running",
      "hobotnica_thread_read",
      "hobotnica_thread_send",
      "hobotnica_thread_organize",
      "hobotnica_thread_interrupt",
      "delegate_task",
      "request_secret",
      "html_preview",
      "html_render",
      "preview_open",
      "preview_status",
    ]) {
      assert.include(combined, required);
    }

    for (const forbidden of [
      "hobotnica_thread_launch",
      "create_threads",
      "t3-code",
      "T3 Code",
      "t3_",
      "T3_ACP_MCP",
      "device_list",
      "device_open",
      "schedule_task",
      "t3_feedback",
      "t3_workflow_stop",
      "t3_environment_",
      "t3_theme_",
      "write_pull_request_guide",
      "read_pull_request_guide",
    ]) {
      assert.notInclude(combined, forbidden);
    }

    for (const section of HOBOTNICA_ORCHESTRATION_SECTIONS) {
      assert.isBelow(
        Buffer.byteLength(section, "utf8"),
        4_000,
        "Codex truncates orchestration sections over 4,000 bytes",
      );
    }
  });

  it("delivers system and prompt instructions once, then adds provider guidance when needed", () => {
    assert.equal(hobotnicaOrchestrationSystemPrompt(true), HOBOTNICA_ORCHESTRATION_INSTRUCTIONS);
    assert.isUndefined(hobotnicaOrchestrationSystemPrompt(false));

    const firstRun = hobotnicaOrchestrationPrompt({
      prompt: "Check the login screen.",
      hasHobotnicaMcp: true,
      orchestrationDelivered: false,
    });
    assert.include(firstRun, "<hobotnica_orchestration_instructions>");
    assert.include(firstRun, HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim());

    const alreadyDelivered = hobotnicaOrchestrationPrompt({
      prompt: "Check the login screen.",
      hasHobotnicaMcp: true,
      orchestrationDelivered: true,
    });
    assert.equal(alreadyDelivered, "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      hobotnicaOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasHobotnicaMcp: true,
        orchestrationDelivered: true,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("delivers ACP instructions with HOBOTNICA_ACP_MCP_CALL fallback and deduplicates steady state", () => {
    const state = {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      mcpFallback: "powershell",
    } as const;
    const first = hobotnicaAcpPromptWithInstructions({ prompt: "Hi.", state });
    assert.include(first, "<hobotnica_instructions>");
    assert.include(first, HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(first, "HOBOTNICA_ACP_MCP_CALL");
    assert.notInclude(first, "T3_ACP_MCP");

    assert.equal(
      hobotnicaAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );

    const http = hobotnicaAcpPromptWithInstructions({
      prompt: "Browser work.",
      state: { ...state, browserToolsAvailable: true, mcpFallback: "none" },
      previousState: state,
    });
    assert.include(http, HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.notInclude(http, "ACP fallback");
    const plan = hobotnicaAcpPromptWithInstructions({
      prompt: "Plan it.",
      state: { interactionMode: "plan", hasHobotnicaMcp: true },
      previousState: state,
    });
    assert.include(plan, "## Hobotnica interaction mode: Plan");
  });
});

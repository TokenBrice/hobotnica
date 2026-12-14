import { assert, describe, it } from "@effect/vitest";

import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS,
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
      "Default `delegate_task` inherits your provider/model",
      "Call `orchestrator_capabilities` only when choosing another provider/model or after a `model_unavailable` or `provider_unavailable` failure",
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

    for (const section of [
      ...HOBOTNICA_ORCHESTRATION_SECTIONS,
      ...HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS,
    ]) {
      assert.isBelow(
        Buffer.byteLength(section, "utf8"),
        4_000,
        "Codex truncates orchestration sections over 4,000 bytes",
      );
    }
    assert.include(
      HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS,
      "Never call a push, merge or release shipped while CI is still running.",
    );
    assert.include(
      HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS,
      'Concurrent child edits need `isolation:"worktree"`.',
    );
    assert.isBelow(
      Buffer.byteLength(HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS.trim(), "utf8"),
      900,
      "writable-child instructions should stay lean",
    );
  });

  it("splits ACP instructions across parent, writable child, and read-only variants", () => {
    const parentState = {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      mcpFallback: "none",
    } as const;
    const childState = { ...parentState, subagent: true } as const;
    const readOnlyState = { ...childState, readOnly: true } as const;

    const parent = hobotnicaAcpPromptWithInstructions({ prompt: "Lead.", state: parentState });
    assert.include(parent, HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(parent, "delegate_wave");
    assert.include(parent, "hobotnica_thread_organize");
    assert.include(parent, "hobotnica_thread_transfer");

    const child = hobotnicaAcpPromptWithInstructions({
      prompt: "Implement.",
      state: childState,
      previousState: parentState,
    });
    assert.include(child, HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS.trim());
    for (const required of [
      "Start no subagents unless your task says to.",
      "hobotnica_thread_read",
      "link",
      "request_secret",
      'delivery: "file"',
      "Try Hobotnica tools by name once before declaring them absent",
      "html_preview",
      "html_render",
    ]) {
      assert.include(child, required);
    }
    for (const forbidden of [
      "delegate_task",
      "delegate_wave",
      "wakeGroup",
      "orchestrator_capabilities",
      "hobotnica_thread_organize",
      "hobotnica_thread_transfer",
      "hobotnica_thread_send",
      "hobotnica_thread_interrupt",
    ]) {
      assert.notInclude(child, forbidden);
    }
    assert.equal(
      hobotnicaAcpPromptWithInstructions({
        prompt: "Continue.",
        state: childState,
        previousState: childState,
      }),
      "Continue.",
    );

    const readOnly = hobotnicaAcpPromptWithInstructions({
      prompt: "Review.",
      state: readOnlyState,
      previousState: childState,
    });
    assert.include(readOnly, "## Hobotnica read-only access");
    assert.include(readOnly, "hobotnica_thread_read");
    assert.include(readOnly, "hobotnica_submit_output");
    for (const forbidden of [
      "request_secret",
      "html_render",
      "delegate_task",
      "hobotnica_thread_organize",
      "hobotnica_thread_transfer",
    ]) {
      assert.notInclude(readOnly, forbidden);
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

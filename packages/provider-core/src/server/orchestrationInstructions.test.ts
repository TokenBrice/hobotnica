import { assert, describe, it } from "@effect/vitest";

import {
  HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS,
  HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS,
  HOBOTNICA_ORCHESTRATION_INSTRUCTIONS,
  HOBOTNICA_ORCHESTRATION_SECTIONS,
  chiefOfStaffOrchestrationSection,
  hobotnicaAcpPromptWithInstructions,
  type HobotnicaAcpInstructionState,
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
      "Call `orchestrator_capabilities` for `worktreeSetup` before worktree briefs, model/provider selection, or `model_unavailable`/`provider_unavailable`",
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

  it("tells proxied ACP sessions to run unlisted tools through tool_call", () => {
    const listed = {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      mcpFallback: "none",
    } as const;
    const byName = "Try Hobotnica tools by name once";
    for (const variant of [{}, { subagent: true }, { readOnly: true }] as const) {
      const state = { ...listed, ...variant };
      const eager = hobotnicaAcpPromptWithInstructions({ prompt: "Go.", state });
      const proxied = hobotnicaAcpPromptWithInstructions({
        prompt: "Go.",
        state: { ...state, proxiesHobotnicaMcp: true },
        previousState: state,
      });
      assert.notInclude(eager, "tool_call");
      assert.include(proxied, "`tool_search`");
      assert.include(proxied, "`tool_call`");
      assert.notInclude(proxied, byName);
    }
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
    for (const prompt of [parent, child, readOnly]) {
      assert.include(prompt, "After compaction, read this thread");
      assert.include(prompt, "`currentThreadId` from `hobotnica_thread_list`");
      assert.include(prompt, "never transcript files");
    }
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

  it("keeps each Chief of Staff section short, scoped and explicit about top-level threads", () => {
    const project = chiefOfStaffOrchestrationSection("project");
    const global = chiefOfStaffOrchestrationSection("global");
    for (const section of [project, global]) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 1_000);
      assert.include(section, 'override "agents NEVER create top-level threads"');
      assert.include(section, "`hobotnica_thread_launch`");
      assert.include(section, '`mode: "queue"`');
      assert.include(section, "`watch: true`");
      assert.include(section, "`wakeGroup`");
      assert.include(section, "Follow `next`; don't poll");
      assert.include(section, "`hobotnica_pending_request`");
      assert.notInclude(section, "—");
    }
    assert.include(project, "`launchedByThreadId`");
    assert.include(project, "Launches watch by default");
    assert.include(project, "Act on blocker and settlement wakes");
    assert.include(project, "never approvals");
    assert.notInclude(project, "scratch");
    assert.include(global, "`chiefOfStaffThreadId`");
    assert.include(global, "`scratch: true`");
    assert.include(global, "You cannot launch top-level threads in other repos");
    assert.include(global, "Escalate approvals and decisions to the user");
  });

  it("adds the Chief of Staff section to ACP only for a writable top-level thread with the role", () => {
    const plain = {
      interactionMode: "default",
      hasHobotnicaMcp: true,
      mcpFallback: "none",
    } as const;
    const deliver = (
      state: HobotnicaAcpInstructionState,
      previousState?: HobotnicaAcpInstructionState,
    ) =>
      hobotnicaAcpPromptWithInstructions({
        prompt: "Go.",
        state,
        ...(previousState === undefined ? {} : { previousState }),
      });
    for (const chiefOfStaffScope of ["project", "global"] as const) {
      const section = chiefOfStaffOrchestrationSection(chiefOfStaffScope);
      const chief = { ...plain, chiefOfStaffScope };
      const promoted = deliver(chief, plain);
      assert.include(promoted, section);
      // The section is the only difference, and it follows the rule it overrides.
      assert.equal(promoted.replace(`\n\n${section}`, ""), deliver(plain));
      assert.isAbove(
        promoted.indexOf(section),
        promoted.indexOf(HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim()),
      );
      assert.equal(deliver(chief, chief), "Go.");
      assert.equal(deliver(plain, chief), deliver(plain));
      for (const ineligible of [
        { subagent: true },
        { readOnly: true },
        { hasHobotnicaMcp: false },
      ] as const) {
        const state = { ...plain, ...ineligible };
        assert.equal(deliver({ ...state, chiefOfStaffScope }), deliver(state));
      }
    }
    assert.include(
      deliver(
        { ...plain, chiefOfStaffScope: "global" },
        { ...plain, chiefOfStaffScope: "project" },
      ),
      chiefOfStaffOrchestrationSection("global"),
    );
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

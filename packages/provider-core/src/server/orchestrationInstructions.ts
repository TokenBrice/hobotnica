import type {
  OrchestrationV2ChiefOfStaffScope,
  ProviderInteractionMode,
} from "@hobotnica/contracts";
import {
  ACP_MCP_CALL_ENV,
  ACP_MCP_ENTRYPOINT_ENV,
  ACP_MCP_NODE_ENV,
} from "@hobotnica/shared/mcpIdentity";

const THREAD_RECALL = `Before answering about a thread id, use \`hobotnica_thread_read\` and cite its verbatim \`link\`. After compaction, read this thread using \`currentThreadId\` from \`hobotnica_thread_list\`, never transcript files.`;
const LATE_TOOLS_INSTRUCTION = "Try Hobotnica tools by name once before declaring them absent.";
const PROXIED_TOOLS_INSTRUCTION =
  "Find unlisted tools with `tool_search` (found = listed), run via `tool_call`.";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const HOBOTNICA_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Hobotnica orchestration

Ordinary coding needs no Hobotnica tools.

- Users create top-level threads; agents NEVER create top-level threads. Use \`delegate_task\` if named or for requested settings, background work or separate checkouts. For one wake use the same \`wakeGroup\`. Use a foreground native child only with your provider, an offered model and settings within yours.
- Use \`hobotnica_thread_transfer(action:"fork")\` only if asked to fork/branch this chat and never use \`fork\` to run parallel or delegated work.
- Default \`delegate_task\` inherits your provider/model. Call \`orchestrator_capabilities\` for \`worktreeSetup\` before worktree briefs, model/provider selection, or \`model_unavailable\`/\`provider_unavailable\`. Set \`target.options\`. Report unavailable providers/models. No unasked switches or native/CLI fallbacks.
- For councils or parallel delegates use \`delegate_wave\`. Put common facts in \`sharedContext\`, goals, edit scope, paths and tests in \`tasks\` or roster \`seatBriefs\`.
- Concurrent edits need \`isolation:"worktree"\`. No child checkout in shell or \`task\`.
- Never call a push, merge or release shipped while CI is still running. Watch the PR and stop, or report pending CI.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`hobotnica_thread_send\`. Fix small issues yourself.
- Follow a running task's \`next\`. Don't poll it (\`task_status\`, sleep, watchers, Monitor, ScheduleWakeup). Use \`task_cancel\` on replaced or unneeded children, never \`hobotnica_thread_interrupt\`. Cancel extras without replacement if asked to reduce or skip.`,
  `- ${THREAD_RECALL}
- On request settle threads via \`hobotnica_thread_organize\`, including this one.
- Use \`request_secret\` for user credentials (login, PIN, token, sudo). No chat ask or handoff. If \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and \`sudo -S -p '' <cmd> < "$file"\`. Pass other input as files.
- ${LATE_TOOLS_INSTRUCTION}`,
  `### Visuals and preview

- Chart trends and comparisons. Show charts and requested visuals here with \`html_preview\` then \`html_render\`, using an HTML path or inline HTML. No server, disk screenshot, text substitute, or page tools for results. Page tools write only on request. For other uses return a \`.png\` path.
`,
];

export const HOBOTNICA_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

export const HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Hobotnica child

- Start no subagents unless your task says to. Respect schemas. Report outcome, paths, checks and risks.
- Concurrent child edits need \`isolation:"worktree"\`.
- Never call a push, merge or release shipped while CI is still running. Watch the PR and stop, or report pending CI.
- ${THREAD_RECALL}
- Use \`request_secret\` for user credentials; no chat ask. For \`sudo\`, use \`delivery: "file"\` and \`sudo -S -p '' <cmd> < "$file"\`.
- ${LATE_TOOLS_INSTRUCTION}
- Show requested visuals via \`html_preview\` then \`html_render\`, a \`.png\` path elsewhere.`,
];

export const HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

const GLOBAL_CHIEF_OF_STAFF_SECTION = `## Global Chief of Staff

In this long-lived thread, override "agents NEVER create top-level threads".
- Plan and prioritize across repos with the user. Route repo work to its Chief of Staff.
- Find repo Chiefs via \`hobotnica_thread_list\` with \`{ allProjects: true, chiefOfStaffOnly: true }\`; follow \`nextCursor\` if set. \`hobotnica_project_list\` also gives \`chiefOfStaffThreadId\`.
- Use \`hobotnica_thread_send\` with \`mode: "queue"\` for new missions. Omit \`mode\` for urgent addenda or corrections to work in progress. Use \`watch: true\` and one \`wakeGroup\` per batch. Follow \`next\`; don't poll.
- For dispatch, cite the \`link\` from list or send verbatim. No extra \`hobotnica_thread_read\` needed.
- For research or standalone work, use \`delegate_task\` or \`hobotnica_thread_launch\` in your project or with \`scratch: true\`. You cannot launch top-level threads in other repos.
- Answer clear \`user_input\` questions via \`hobotnica_pending_request\`. Escalate approvals and decisions to the user.`;

const PROJECT_CHIEF_OF_STAFF_SECTION = `## Project Chief of Staff

In this thread only, override "agents NEVER create top-level threads".
- Discuss design, plans and triage with the user and Global Chief of Staff. Keep this persistent thread lean. Delegate heavy codebase surveys and verification to Orchestrators or subagents.
- Delegate implementation to one top-level Orchestrator per task via \`hobotnica_thread_launch\` with the brief as \`message\`. Omit \`workspaceStrategy\` for a new worktree (shared folder if no commit). Each runs its own \`delegate_wave\`.
- Launches watch by default. Batch with \`wakeGroup\`. Follow \`next\`; don't poll. Act on blocker and settlement wakes.
- Track Orchestrators via \`hobotnica_thread_list\` (\`launchedByThreadId\`). Use \`hobotnica_thread_send\` with \`watch: true\` and \`mode: "queue"\` for new missions. Omit \`mode\` for addenda or corrections to active work.
- Answer clear questions via \`hobotnica_pending_request\`, never approvals. Escalate to the user or Global Chief of Staff.`;

/** Replaces the section above for a thread whose conversation still holds it after losing the role. */
export const CHIEF_OF_STAFF_REVOKED_SECTION = `## Chief of Staff role removed

This thread is no longer a Chief of Staff. Disregard its earlier Chief of Staff instructions. "Agents NEVER create top-level threads" applies again: do not call \`hobotnica_thread_launch\`.`;

/** Only for a writable Chief of Staff thread that is not a subagent, after the orchestration sections. */
export function chiefOfStaffOrchestrationSection(scope: OrchestrationV2ChiefOfStaffScope): string {
  return scope === "global" ? GLOBAL_CHIEF_OF_STAFF_SECTION : PROJECT_CHIEF_OF_STAFF_SECTION;
}

export const HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS = `

## Hobotnica browser

For browser work, share \`preview_*\` with the user. Start with \`preview_status\`, then \`preview_open\` if no tab is automatable. Prefer snapshot locators to coordinates. Switch only on request, missing preview tools, unsupported \`preview_open\`, or two preview failures on one step. Quote any error before switching.
- Use \`preview_*\` only for current requests naming a page/tab or asking for browser work. No unasked edit verification or demos, or repeats from earlier turns. For public pages, fetch/search unless asked for browser work, when only preview tools apply. Close tabs you opened before replying unless requested or in use by the user.
`;

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const HOBOTNICA_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback when Hobotnica tools are absent and \`${ACP_MCP_NODE_ENV}\` is set: \`ELECTRON_RUN_AS_NODE=1 "$${ACP_MCP_NODE_ENV}" \${${ACP_MCP_ENTRYPOINT_ENV}:+"$${ACP_MCP_ENTRYPOINT_ENV}"} acp-mcp-call orchestrator_capabilities '{}'\`.`;

const HOBOTNICA_ACP_WINDOWS_FALLBACK_INSTRUCTIONS = `ACP fallback in PowerShell when Hobotnica tools are absent: \`'{}' | & $env:${ACP_MCP_CALL_ENV} orchestrator_capabilities -\`. Escape non-ASCII JSON as \`\\uXXXX\`.`;

const HOBOTNICA_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Hobotnica interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Hobotnica supplies a different interaction-mode instruction.`;

const HOBOTNICA_ACP_PLAN_MODE_INSTRUCTIONS = `## Hobotnica interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Hobotnica supplies a different interaction-mode instruction.`;

const READ_ONLY_INSTRUCTIONS = `## Hobotnica read-only access

Inspect and report only. Do not change files, delegate, or perform write actions. Use only read actions on tools with multiple actions.`;

const READ_ONLY_MCP_INSTRUCTIONS = `${THREAD_RECALL} Report findings in your reply. Use \`hobotnica_submit_output\` when a structured result is requested and \`send_to_user\` for urgent updates when available.`;

export interface HobotnicaAcpInstructionState {
  readonly readOnly?: boolean;
  readonly subagent?: boolean;
  readonly chiefOfStaffScope?: OrchestrationV2ChiefOfStaffScope;
  readonly interactionMode: ProviderInteractionMode;
  readonly hasHobotnicaMcp: boolean;
  readonly browserToolsAvailable?: boolean;
  readonly mcpFallback?: "shell" | "powershell" | "none";
  /** Unlisted Hobotnica tools run through `tool_call`, so calling them by name fails. */
  readonly proxiesHobotnicaMcp?: boolean;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function hobotnicaAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: HobotnicaAcpInstructionState;
  readonly previousState?: HobotnicaAcpInstructionState;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasHobotnicaMcp === input.state.hasHobotnicaMcp &&
    input.previousState.readOnly === input.state.readOnly &&
    input.previousState.subagent === input.state.subagent &&
    input.previousState.chiefOfStaffScope === input.state.chiefOfStaffScope &&
    input.previousState.browserToolsAvailable === input.state.browserToolsAvailable &&
    input.previousState.mcpFallback === input.state.mcpFallback &&
    (input.previousState.proxiesHobotnicaMcp ?? false) ===
      (input.state.proxiesHobotnicaMcp ?? false)
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? HOBOTNICA_ACP_PLAN_MODE_INSTRUCTIONS
      : HOBOTNICA_ACP_DEFAULT_MODE_INSTRUCTIONS,
  ];
  if (input.state.readOnly) instructions.push(READ_ONLY_INSTRUCTIONS);
  if (input.state.hasHobotnicaMcp) {
    if (input.state.readOnly) {
      instructions.push(
        input.state.proxiesHobotnicaMcp
          ? `${READ_ONLY_MCP_INSTRUCTIONS} ${PROXIED_TOOLS_INSTRUCTION}`
          : READ_ONLY_MCP_INSTRUCTIONS,
      );
    } else {
      if (input.state.browserToolsAvailable === true) {
        instructions.push(HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS.trim());
      }
      const orchestration = (
        input.state.subagent === true
          ? HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS
          : HOBOTNICA_ORCHESTRATION_INSTRUCTIONS
      ).trim();
      instructions.push(
        input.state.proxiesHobotnicaMcp
          ? orchestration.replace(LATE_TOOLS_INSTRUCTION, PROXIED_TOOLS_INSTRUCTION)
          : orchestration,
      );
      if (input.state.subagent !== true && input.state.chiefOfStaffScope !== undefined) {
        instructions.push(chiefOfStaffOrchestrationSection(input.state.chiefOfStaffScope));
      }
    }
    if (input.state.mcpFallback !== "none") {
      instructions.push(
        input.state.mcpFallback === "powershell"
          ? HOBOTNICA_ACP_WINDOWS_FALLBACK_INSTRUCTIONS
          : HOBOTNICA_ACP_MCP_FALLBACK_INSTRUCTIONS,
      );
    }
  }
  return `<hobotnica_instructions>\n${instructions.join("\n\n")}\n</hobotnica_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

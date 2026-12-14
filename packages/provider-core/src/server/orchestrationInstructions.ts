import type { ProviderInteractionMode } from "@hobotnica/contracts";
import {
  ACP_MCP_CALL_ENV,
  ACP_MCP_ENTRYPOINT_ENV,
  ACP_MCP_NODE_ENV,
} from "@hobotnica/shared/mcpIdentity";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const HOBOTNICA_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Hobotnica orchestration

Ordinary coding needs no Hobotnica tools.

- Users create top-level threads; agents NEVER create top-level threads. Use \`delegate_task\` if named or for requested settings, background work or separate checkouts. For one wake use the same \`wakeGroup\`. Use a foreground native child only with your provider, an offered model and settings within yours.
- Use \`hobotnica_thread_transfer(action:"fork")\` only if asked to fork/branch this chat and never use \`fork\` to run parallel or delegated work.
- Default \`delegate_task\` inherits your provider/model. Call \`orchestrator_capabilities\` only when choosing another provider/model or after a \`model_unavailable\` or \`provider_unavailable\` failure. Set \`target.options\`. Report unavailable providers/models. No unasked switches or native/CLI fallbacks.
- For councils or parallel delegates use \`delegate_wave\`. Put common facts in \`sharedContext\`, goals, edit scope, paths and tests in \`tasks\` or roster \`seatBriefs\`.
- Concurrent edits need \`isolation:"worktree"\`. No child checkout in shell or \`task\`.
- Never call a push, merge or release shipped while CI is still running. Watch an open PR and end your turn or report pending CI.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`hobotnica_thread_send\`. Fix small issues yourself.
- Follow a running task's \`next\`. Don't poll it (\`task_status\`, sleep, watchers, Monitor, ScheduleWakeup). Use \`task_cancel\` on replaced or unneeded children, never \`hobotnica_thread_interrupt\`. Cancel extras without replacement if asked to reduce or skip.`,
  `- Before answering about a given thread id, call \`hobotnica_thread_read\`. Settle any thread on request with \`hobotnica_thread_organize\`, including this one.
- Mention threads by their verbatim \`link\`.
- Use \`request_secret\` for credentials only the user can supply (login, token, PIN, pairing code, sudo password). No chat ask or handoff. If \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and \`sudo -S -p '' <cmd> < "$file"\`. Pass other input as file arguments since the password takes stdin.
- Try Hobotnica tools by name once before declaring them absent (they may load late).`,
  `### Visuals and preview

- Chart trends and comparisons. Show charts and requested visuals here with \`html_preview\` then \`html_render\`, using an HTML path or inline HTML. No server, disk screenshot, text substitute, or page tools for results. Page tools write only on request. For images to use elsewhere, return a \`.png\` file path instead.
`,
];

export const HOBOTNICA_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

export const HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Hobotnica child

- Work directly. Start no subagents unless your task says to. Respect schemas. Report outcome, paths, checks and risks.
- Concurrent child edits need \`isolation:"worktree"\`.
- Never call a push, merge or release shipped while CI is still running. Watch an open PR and end your turn or report pending CI.
- Before answering about a thread id, call \`hobotnica_thread_read\` and cite its verbatim \`link\`.
- Use \`request_secret\` for user-supplied credentials (login, token, PIN, sudo password); no chat ask. For \`sudo\`, use \`delivery: "file"\` and \`sudo -S -p '' <cmd> < "$file"\`.
- Try Hobotnica tools by name once before declaring them absent (they may load late).
- Show requested charts/visuals with \`html_preview\` then \`html_render\` (return a \`.png\` path if used elsewhere).`,
];

export const HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_CHILD_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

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

const READ_ONLY_MCP_INSTRUCTIONS = `Before answering about a thread id, call \`hobotnica_thread_read\` and use its verbatim \`link\`. Report findings in your reply. Use \`hobotnica_submit_output\` when a structured result is requested and \`send_to_user\` for urgent updates when available.`;

export interface HobotnicaAcpInstructionState {
  readonly readOnly?: boolean;
  readonly subagent?: boolean;
  readonly interactionMode: ProviderInteractionMode;
  readonly hasHobotnicaMcp: boolean;
  readonly browserToolsAvailable?: boolean;
  readonly mcpFallback?: "shell" | "powershell" | "none";
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function hobotnicaAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: HobotnicaAcpInstructionState;
  readonly previousState?: HobotnicaAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasHobotnicaMcp === input.state.hasHobotnicaMcp &&
    input.previousState.readOnly === input.state.readOnly &&
    input.previousState.subagent === input.state.subagent &&
    input.previousState.browserToolsAvailable === input.state.browserToolsAvailable &&
    input.previousState.mcpFallback === input.state.mcpFallback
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
      instructions.push(READ_ONLY_MCP_INSTRUCTIONS);
    } else {
      if (input.state.browserToolsAvailable === true) {
        instructions.push(HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS.trim());
      }
      instructions.push(
        (input.state.subagent === true
          ? HOBOTNICA_CHILD_ORCHESTRATION_INSTRUCTIONS
          : HOBOTNICA_ORCHESTRATION_INSTRUCTIONS
        ).trim(),
      );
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

function prependHobotnicaOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<hobotnica_orchestration_instructions>${instructions.trim()}</hobotnica_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function hobotnicaOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasHobotnicaMcp: boolean;
  readonly orchestrationDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasHobotnicaMcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered ? HOBOTNICA_ORCHESTRATION_INSTRUCTIONS : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependHobotnicaOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function hobotnicaOrchestrationSystemPrompt(hasHobotnicaMcp: boolean): string | undefined {
  return hasHobotnicaMcp ? HOBOTNICA_ORCHESTRATION_INSTRUCTIONS : undefined;
}

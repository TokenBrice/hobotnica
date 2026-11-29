import type { ProviderInteractionMode } from "@hobotnica/contracts";
import {
  ACP_MCP_CALL_ENV,
  ACP_MCP_ENTRYPOINT_ENV,
  ACP_MCP_NODE_ENV,
} from "@hobotnica/shared/mcpIdentity";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const HOBOTNICA_ORCHESTRATION_SECTIONS: ReadonlyArray<string> = [
  `## Hobotnica orchestration

Ordinary coding tasks need no Hobotnica tools.

- Users create top-level threads; agents NEVER create top-level threads. Spawn children via \`delegate_task\` for model smoke tests, verification, or parallel agent work. Only use your native tool when the child uses your provider, an offered model, and settings within yours (Claude \`Agent\` with \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for requested settings, separate checkouts (\`isolation:"worktree"\`), or when named. A native type on another provider's model also needs \`delegate_task\`. Background agent: \`delegate_task\`, never a background \`Agent\`. In Codex it is outside Code Mode \`ALL_TOOLS\`.
- Use \`hobotnica_thread_transfer(action:"fork")\` only when the user asks to fork or branch this conversation; never use \`fork\` to run parallel or delegated work.
- Call \`orchestrator_capabilities\` once per thread before first delegation, again only after errors or user-named provider changes. Set \`target.options\`. Report unavailable providers/models. No unasked switches or native/CLI fallbacks. No child checkout in shell or \`task\`.
- Use \`delegate_wave\` for requested waves or councils.
- Use \`isolation:"worktree"\` for concurrent edits.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`hobotnica_thread_send\`. Fix small findings yourself. If told to skip or reduce delegates, \`task_cancel\` extras without replacements.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Cancel replaced or unneeded runs with \`task_cancel\`, never \`hobotnica_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- Before answering about a given thread id, call \`hobotnica_thread_read\`. Settle any thread on request with \`hobotnica_thread_organize\`, including this one.
- Mention threads by their verbatim \`link\`.
- Use \`request_secret\` for credentials only the user can supply (login, token, PIN, pairing code, sudo password). No chat ask or handoff. If \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and \`sudo -S -p '' <cmd> < "$file"\`. Pass other input as file arguments since the password takes stdin.
- Try Hobotnica tools by name once before declaring them absent (they may load late).`,
  `### Visuals and preview

- Chart trends and comparisons. Show charts and requested visuals here with \`html_preview\` then \`html_render\`, using an HTML path or inline HTML. No server, disk screenshot, text substitute, or page tools for results. Page tools write only on request. For images to use elsewhere, return a \`.png\` file path instead.
- Use \`preview_*\` only for current requests naming a page/tab or asking for browser work, including recording edits. No unasked edit verification or demos, or repeats from earlier turns. For public pages, fetch/search unless asked for browser work, when only preview tools apply. Close tabs you opened before replying unless requested or in use by the user.`,
];

export const HOBOTNICA_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

export const HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS = `

## Hobotnica browser

For browser work, share \`preview_*\` with the user. Start with \`preview_status\`, then \`preview_open\` if no tab is automatable. Prefer snapshot locators to coordinates. Switch only on request, missing preview tools, unsupported \`preview_open\`, or two preview failures on one step. Quote any error before switching.
`;

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const HOBOTNICA_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the Hobotnica tools are absent and \`${ACP_MCP_NODE_ENV}\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$${ACP_MCP_NODE_ENV}" \${${ACP_MCP_ENTRYPOINT_ENV}:+"$${ACP_MCP_ENTRYPOINT_ENV}"} acp-mcp-call orchestrator_capabilities '{}'\` (\`${ACP_MCP_ENTRYPOINT_ENV}\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`${ACP_MCP_CALL_ENV}\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:${ACP_MCP_CALL_ENV} orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const HOBOTNICA_ACP_DEFAULT_MODE_INSTRUCTIONS = `## Hobotnica interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Hobotnica supplies a different interaction-mode instruction.`;

const HOBOTNICA_ACP_PLAN_MODE_INSTRUCTIONS = `## Hobotnica interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until Hobotnica supplies a different interaction-mode instruction.`;

export interface HobotnicaAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasHobotnicaMcp: boolean;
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
    input.previousState.hasHobotnicaMcp === input.state.hasHobotnicaMcp
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? HOBOTNICA_ACP_PLAN_MODE_INSTRUCTIONS
      : HOBOTNICA_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasHobotnicaMcp
      ? [
          HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS.trim(),
          HOBOTNICA_ORCHESTRATION_INSTRUCTIONS.trim(),
          HOBOTNICA_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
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

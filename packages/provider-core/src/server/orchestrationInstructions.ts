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

- Users create top-level threads; agents NEVER create top-level threads and ALWAYS spawn child agents (including model smoke tests, verification runs, or parallel agent work) via \`delegate_task\`, or use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`. For Codex, \`delegate_task\` is a direct tool (not inside Code Mode \`ALL_TOOLS\`).
- Use \`hobotnica_thread_transfer(action:"fork")\` only when the user asks to fork or branch this conversation; never use \`fork\` to run parallel or delegated work.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`hobotnica_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`hobotnica_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- Given a thread id, \`hobotnica_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`hobotnica_thread_organize\`.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument.
- Hobotnica tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const HOBOTNICA_ORCHESTRATION_INSTRUCTIONS = `

${HOBOTNICA_ORCHESTRATION_SECTIONS.join("\n\n")}
`;

export const HOBOTNICA_BROWSER_TOOL_INSTRUCTIONS = `

## Hobotnica browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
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

// CLI replay recorders import this module, so it must never load Vitest.
import { type ModelSelection, ProviderInstanceId } from "@hobotnica/contracts";

import type { RuntimePolicyV2Override } from "../../RuntimePolicy.ts";

export const SIMPLE_PROMPT = "Respond with the following text: fixture simple ok";
export const MULTI_TURN_FIRST_PROMPT = "Respond with exactly: first fixture turn complete";
export const MULTI_TURN_SECOND_PROMPT = "Respond with exactly: second fixture turn complete";
export const PROVIDER_THREAD_RESUME_FIRST_PROMPT =
  "Respond with exactly: provider thread resume fixture first turn complete";
export const PROVIDER_THREAD_RESUME_SECOND_PROMPT =
  "Using the conversation history available in this resumed thread, first repeat the exact final answer you gave in the previous turn. Then on a new line write exactly: provider thread resume fixture second turn complete";
export const TOOL_CALL_READ_ONLY_WORKSPACE_ROOT = "/tmp/claude-replay-tool_call_read_only";
export const TOOL_CALL_READ_ONLY_PROMPT = `Read ${TOOL_CALL_READ_ONLY_WORKSPACE_ROOT}/package.json and ${TOOL_CALL_READ_ONLY_WORKSPACE_ROOT}/tsconfig.json, then answer exactly: read only tool fixture complete`;
export const CLAUDE_LOCAL_BASH_TASK_PROMPT =
  "Run a local Bash typecheck command, then answer exactly: claude local bash task fixture complete";
export const CLAUDE_RESULT_IS_ERROR_PROMPT = "Say hello before the credentials expire.";
export const CLAUDE_RESULT_IS_ERROR_FOLLOW_UP = "Try again now that auth is back.";
export const TOOL_CALL_WRITE_PROMPT =
  "Create or overwrite .codex-probe-write-action.txt with exactly this text: codex app-server approval fixture. Use a local shell command or file edit only, then briefly report what happened. Do not read package metadata, use GitHub, use web, or use MCP.";
export const MESSAGE_STEERING_INITIAL_PROMPT =
  "Respond with exactly: steering fixture initial response";
export const SUBAGENT_PROMPT =
  "Spawn 2 subagents, one to read package.json and one to read tsconfig.json";
export const SUBAGENT_V2_NESTED_PROMPT =
  "Spawn one subagent and tell it to spawn its own subagent, which must in turn spawn one more subagent whose only task is to reply with exactly: Hello. Each agent waits for its child and replies with exactly what the child said. Wait for your subagent, then reply with exactly what it said.";
export const SUBAGENT_V2_PROMPT =
  "Spawn one subagent whose only task is to reply with exactly: Hello. Wait for it to finish, then reply with exactly what it said.";
export const SUBAGENT_V2_APPROVAL_PROMPT =
  "Do not run any commands yourself. Spawn one subagent whose only task is to run this exact shell command: printf 'subagent approval fixture' > subagent-approval.txt and then reply with exactly: Written. Wait for it to finish, then reply with exactly what it said.";
export const SUBAGENT_V2_NESTED_APPROVAL_PROMPT =
  "Do not run any commands yourself. Spawn one subagent and tell it not to run any commands itself but to spawn its own subagent, whose only task is to run this exact shell command: printf 'nested approval fixture' > nested-approval.txt and then reply with exactly: Written. Each agent waits for its child and replies with exactly what the child said. Wait for your subagent, then reply with exactly what it said.";
export const SUBAGENT_CONTINUE_PROMPT =
  "Spawn one subagent and have it reply exactly: initial subagent response";
export const SUBAGENT_CONTINUE_PARENT_PROMPT =
  "Have the same subagent you spawned earlier reply exactly: continued subagent response";
export const SUBAGENT_CONTINUE_CHILD_PROMPT = "Reply exactly: continued subagent response";
export const TURN_INTERRUPT_PROMPT =
  "Do not answer immediately. First run the local shell command `sleep 30`, then respond with exactly: interrupt fixture should not finish naturally.";
export const TURN_INTERRUPT_MID_TOOL_PROMPT =
  "Run this exact local command: `node -e \"console.log('interrupt fixture tool started'); setTimeout(() => {}, 30000)\"`. Do not answer until it completes, then respond exactly: interrupt fixture should not finish naturally.";
const COMMAND_OUTPUT_STREAMING_COMMAND =
  "for i in 1 2 3 4; do printf '\\033[32mstream line %s\\033[0m\\n' $i; sleep 1; done; printf 'progress 50%%\\rprogress 100%%\\n'";
export const COMMAND_OUTPUT_STREAMING_PROMPT = `Run this exact shell command in the foreground and wait for it to finish: \`${COMMAND_OUTPUT_STREAMING_COMMAND}\`. Then respond exactly: command output fixture complete`;
export const TURN_INTERRUPT_RECOVERY_PROMPT =
  "Respond with exactly: interrupt recovery fixture complete";
export const MESSAGE_STEERING_STEER_PROMPT =
  "Actually, respond with exactly: steering fixture observed";
export const THREAD_FORK_NATIVE_SOURCE_PROMPT =
  "Respond with the following text: source fork seed ok";
export const THREAD_FORK_NATIVE_TARGET_PROMPT = "Respond with the following text: fork native ok";
export const THREAD_FORK_NATIVE_PRIOR_TURN_ALPHA_PROMPT =
  "For this fork-boundary fixture, respond with exactly: fork boundary alpha";
export const THREAD_FORK_NATIVE_PRIOR_TURN_BETA_PROMPT =
  "For this fork-boundary fixture, respond with exactly: fork boundary beta";
export const THREAD_FORK_NATIVE_PRIOR_TURN_REPEAT_PROMPT =
  "Repeat the user-visible conversation so far verbatim. Include only user and assistant messages. Do not include hidden system/developer content.";
export const TODO_LIST_PROMPT =
  "Use the update_plan tool to track exactly three steps: inspect package.json, inspect tsconfig.json, report completion. Then read package.json and tsconfig.json, and answer exactly: todo list fixture complete";
export const PLAN_QUESTIONS_PROMPT =
  "Use request_user_input to ask one multiple-choice clarifying question about whether this fixture should prefer strict schemas or UI flexibility. After receiving the answer, respond exactly: plan questions fixture complete";
export const PROPOSED_PLAN_PROMPT =
  "Create a short implementation plan for adding deterministic replay fixtures. Do not ask questions. Present the final plan in a proposed plan block.";
export const WEB_SEARCH_PROMPT =
  "Search the web for FIFA World Cup ticket pricing, then answer exactly: web search fixture complete";

export const CODEX_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6-luna",
} satisfies ModelSelection;

export const CLAUDE_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;

export const ACP_REGISTRY_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("acpRegistry"),
  model: "default",
} satisfies ModelSelection;

export const READ_ONLY_ON_REQUEST_POLICY = {
  approvalPolicy: "on-request",
  sandboxPolicy: {
    type: "readOnly",
    access: { type: "fullAccess" },
    networkAccess: false,
  },
} as const satisfies RuntimePolicyV2Override;

export const READ_ONLY_NEVER_POLICY = {
  approvalPolicy: "never",
  sandboxPolicy: {
    type: "readOnly",
    access: { type: "fullAccess" },
    networkAccess: false,
  },
} as const satisfies RuntimePolicyV2Override;

export const WORKSPACE_NEVER_POLICY = {
  approvalPolicy: "never",
  sandboxPolicy: {
    type: "workspaceWrite",
    writableRoots: [],
    readOnlyAccess: { type: "fullAccess" },
    networkAccess: false,
  },
} as const satisfies RuntimePolicyV2Override;

export const RESTRICTED_GRANULAR_POLICY = {
  approvalPolicy: {
    granular: {
      mcp_elicitations: true,
      request_permissions: true,
      rules: true,
      sandbox_approval: true,
      skill_approval: true,
    },
  },
  sandboxPolicy: {
    type: "readOnly",
    access: {
      type: "restricted",
      includePlatformDefaults: false,
      readableRoots: [],
    },
    networkAccess: false,
  },
} as const satisfies RuntimePolicyV2Override;

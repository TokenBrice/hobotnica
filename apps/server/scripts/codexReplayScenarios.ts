import type * as CodexSchema from "effect-codex-app-server/schema";

import {
  COMMAND_OUTPUT_STREAMING_PROMPT,
  MESSAGE_STEERING_INITIAL_PROMPT,
  MESSAGE_STEERING_STEER_PROMPT,
  MULTI_TURN_FIRST_PROMPT,
  MULTI_TURN_SECOND_PROMPT,
  PLAN_QUESTIONS_PROMPT,
  PROPOSED_PLAN_PROMPT,
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
  SIMPLE_PROMPT,
  SUBAGENT_CONTINUE_PARENT_PROMPT,
  SUBAGENT_CONTINUE_PROMPT,
  SUBAGENT_PROMPT,
  SUBAGENT_V2_APPROVAL_PROMPT,
  SUBAGENT_V2_NESTED_APPROVAL_PROMPT,
  SUBAGENT_V2_NESTED_PROMPT,
  SUBAGENT_V2_PROMPT,
  TODO_LIST_PROMPT,
  TOOL_CALL_WRITE_PROMPT,
  TURN_INTERRUPT_MID_TOOL_PROMPT,
  TURN_INTERRUPT_PROMPT,
  WEB_SEARCH_PROMPT,
} from "../src/orchestration-v2/testkit/fixtures/fixturePrompts.ts";

const CODEX_REPLAY_PLAN_MODE_DEVELOPER_INSTRUCTIONS =
  process.env.T3_CODEX_REPLAY_PLAN_DEVELOPER_INSTRUCTIONS ??
  "You are in Plan mode. Prefer request_user_input for clarifying questions. When presenting a complete plan, wrap it in <proposed_plan> and </proposed_plan>.";
const CODEX_REPLAY_DEFAULT_MODEL = "gpt-6-luna";

const SCENARIO_NAMES = [
  "simple",
  "tool_call_read_only_on_request",
  "tool_call_workspace_never",
  "tool_call_restricted_granular",
  "subagent",
  "subagent_continue",
  "subagent_v2",
  "subagent_v2_approval",
  "subagent_v2_nested",
  "subagent_v2_nested_approval",
  "multi_turn",
  "queued_turn",
  "provider_thread_resume",
  "todo_list",
  "web_search",
  "plan_questions",
  "proposed_plan",
  "message_steering",
  "turn_interrupt",
  "turn_interrupt_mid_tool",
  "command_output_streaming",
] as const;

export type ScenarioName = (typeof SCENARIO_NAMES)[number];
export type TurnStartParams = CodexSchema.ClientRequestParamsByMethod["turn/start"] & {
  readonly collaborationMode?: CodexSchema.V2TurnStartParams__CollaborationMode;
};
export type TurnStartInput = TurnStartParams["input"];
export type TurnStartResponse = CodexSchema.ClientRequestResponsesByMethod["turn/start"];
type SandboxPolicy = NonNullable<TurnStartParams["sandboxPolicy"]>;
type ApprovalPolicy = NonNullable<TurnStartParams["approvalPolicy"]>;

export interface ReplayRun {
  readonly name: string;
  readonly prompt?: string;
  readonly description: string;
  readonly steps: ReadonlyArray<ReplayStep>;
  readonly turnDefaults?: Omit<TurnStartParams, "input" | "threadId">;
  readonly interactionMode?: "plan";
  /** Recorder overrides; replay ignores keys listed in the header's `recorderThreadConfigKeys`. */
  readonly threadConfig?: Readonly<Record<string, boolean | number | string>>;
}

export type ReplayStep =
  | {
      readonly type: "turn";
      readonly label: string;
      readonly prompt: string;
      readonly thread?: string;
      readonly turnOverrides?: Omit<TurnStartParams, "input" | "threadId">;
    }
  | {
      readonly type: "steeredTurn";
      readonly label: string;
      readonly prompt: string;
      readonly steer: string;
      readonly turnOverrides?: Omit<TurnStartParams, "input" | "threadId">;
    }
  | {
      readonly type: "interruptedTurn";
      readonly label: string;
      readonly prompt: string;
      readonly interruptAfterMs?: number;
      readonly interruptAfterCommandExecutionStarted?: boolean;
      readonly turnOverrides?: Omit<TurnStartParams, "input" | "threadId">;
    }
  | {
      readonly type: "fork";
      readonly label: string;
      readonly from?: string;
      readonly as?: string;
    };

export type TurnReplayStep = Exclude<ReplayStep, { readonly type: "fork" }>;

export interface ReplayScenario {
  readonly name: ScenarioName;
  readonly fileName: `${ScenarioName}.ndjson`;
  readonly description: string;
  readonly model?: string;
  readonly runs: ReadonlyArray<ReplayRun>;
}

export function parseCodexReplayScenarios(
  scenarioFlags: ReadonlyArray<string>,
  envScenarios?: string,
): ReadonlyArray<ScenarioName> {
  const rawValues = [...scenarioFlags, ...(envScenarios ? [envScenarios] : [])];
  const requested = rawValues.length > 0 ? rawValues : ["simple"];
  const names = requested.flatMap((value) =>
    value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );

  if (names.includes("all")) {
    return SCENARIO_NAMES;
  }

  const expandedNames = names.flatMap((name) =>
    name === "tool_call"
      ? [
          "tool_call_read_only_on_request",
          "tool_call_workspace_never",
          "tool_call_restricted_granular",
        ]
      : [name],
  );

  const invalid = expandedNames.filter(
    (name): name is string => !SCENARIO_NAMES.includes(name as ScenarioName),
  );
  if (invalid.length > 0) {
    throw new Error(`Unknown scenario(s): ${invalid.join(", ")}`);
  }

  return [...new Set(expandedNames)] as ReadonlyArray<ScenarioName>;
}

function readOnlyFullAccessSandbox(): SandboxPolicy {
  return {
    networkAccess: false,
    type: "readOnly",
  };
}

function readOnlyRestrictedSandbox(): SandboxPolicy {
  return {
    networkAccess: false,
    type: "readOnly",
  };
}

function workspaceWriteSandbox(): SandboxPolicy {
  return {
    networkAccess: false,
    type: "workspaceWrite",
    writableRoots: [],
  };
}

function granularApprovalPolicy(): ApprovalPolicy {
  return {
    granular: {
      mcp_elicitations: true,
      request_permissions: true,
      rules: true,
      sandbox_approval: true,
      skill_approval: true,
    },
  };
}

export function scenarioModel(scenario: ReplayScenario, modelOverride?: string): string {
  return modelOverride ?? scenario.model ?? CODEX_REPLAY_DEFAULT_MODEL;
}

export function planCollaborationMode(
  model: string,
): CodexSchema.V2TurnStartParams__CollaborationMode {
  return {
    mode: "plan",
    settings: {
      developer_instructions: CODEX_REPLAY_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
      model,
      reasoning_effort: "medium",
    },
  };
}

export function scenarios(): ReadonlyArray<ReplayScenario> {
  return [
    {
      name: "simple",
      fileName: "simple.ndjson",
      description: "One thread and one turn with a deterministic text-only response.",
      runs: [
        {
          name: "simple",
          description: "Single text-only turn.",
          prompt: SIMPLE_PROMPT,
          steps: [{ type: "turn", label: "simple", prompt: SIMPLE_PROMPT }],
        },
      ],
    },
    {
      name: "tool_call_read_only_on_request",
      fileName: "tool_call_read_only_on_request.ndjson",
      description:
        "Write a small fixture file with read-only full filesystem visibility and on-request approvals.",
      // gpt-6-luna declines to attempt the write under a read-only sandbox; gpt-6-sol tries it.
      model: "gpt-6-sol",
      runs: [
        {
          name: "read-only-on-request",
          description:
            "Write action under read-only full filesystem visibility with on-request approvals.",
          prompt: TOOL_CALL_WRITE_PROMPT,
          turnDefaults: {
            approvalPolicy: "on-request",
            sandboxPolicy: readOnlyFullAccessSandbox(),
          },
          steps: [{ type: "turn", label: "write-fixture-file", prompt: TOOL_CALL_WRITE_PROMPT }],
        },
      ],
    },
    {
      name: "tool_call_workspace_never",
      fileName: "tool_call_workspace_never.ndjson",
      description:
        "Write a small fixture file with workspace-write sandbox policy and never approvals.",
      runs: [
        {
          name: "workspace-never",
          description:
            "Write action under workspace-write policy with never approvals for baseline no-prompt behavior.",
          prompt: TOOL_CALL_WRITE_PROMPT,
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: workspaceWriteSandbox(),
          },
          steps: [{ type: "turn", label: "write-fixture-file", prompt: TOOL_CALL_WRITE_PROMPT }],
        },
      ],
    },
    {
      name: "tool_call_restricted_granular",
      fileName: "tool_call_restricted_granular.ndjson",
      description:
        "Write a small fixture file with restricted read access and granular approval flags enabled.",
      // gpt-5.6-terra uses apply_patch, which raises this approval; gpt-6 uses the shell.
      model: "gpt-5.6-terra",
      runs: [
        {
          name: "restricted-granular",
          description:
            "Write action under restricted read access with granular approval flags enabled, intended to capture permission request flows when Codex escalates.",
          prompt: TOOL_CALL_WRITE_PROMPT,
          turnDefaults: {
            approvalPolicy: granularApprovalPolicy(),
            sandboxPolicy: readOnlyRestrictedSandbox(),
          },
          steps: [
            {
              type: "turn",
              label: "write-fixture-file",
              prompt: TOOL_CALL_WRITE_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "subagent",
      fileName: "subagent.ndjson",
      description: "One root turn that asks Codex to spawn two collab agents.",
      // gpt-5.6-luna still runs multi-agent v1, the only live source of collabAgentToolCall.
      model: "gpt-5.6-luna",
      runs: [
        {
          name: "two-subagents",
          description: "Root turn asks for two subagents reading different files.",
          prompt: SUBAGENT_PROMPT,
          // Without this, children read the recording user's own skills into the fixture.
          threadConfig: { "skills.include_instructions": false },
          turnDefaults: {
            approvalPolicy: "on-request",
            sandboxPolicy: readOnlyFullAccessSandbox(),
          },
          steps: [{ type: "turn", label: "spawn-two-subagents", prompt: SUBAGENT_PROMPT }],
        },
      ],
    },
    {
      name: "subagent_v2",
      fileName: "subagent_v2.ndjson",
      description:
        "One root turn on a multi-agent v2 model that spawns one native subagent and waits for it.",
      runs: [
        {
          name: "spawn-v2-subagent",
          description:
            "The default model runs multi-agent v2, so Codex emits subAgentActivity items.",
          steps: [{ type: "turn", label: "spawn-v2-subagent", prompt: SUBAGENT_V2_PROMPT }],
        },
      ],
    },
    {
      name: "subagent_v2_approval",
      fileName: "subagent_v2_approval.ndjson",
      description:
        "One root turn in approval-required mode whose multi-agent v2 subagent runs a command that needs approval.",
      runs: [
        {
          name: "spawn-v2-subagent-needing-approval",
          description:
            "The child inherits the root's approval policy, so its write asks the client for approval on the child's native thread and turn.",
          turnDefaults: {
            approvalPolicy: "untrusted",
            sandboxPolicy: { type: "readOnly" },
          },
          steps: [
            {
              type: "turn",
              label: "spawn-v2-subagent-needing-approval",
              prompt: SUBAGENT_V2_APPROVAL_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "subagent_v2_nested",
      fileName: "subagent_v2_nested.ndjson",
      description:
        "One root turn on a multi-agent v2 model whose subagent spawns a subagent that spawns a leaf.",
      runs: [
        {
          name: "spawn-nested-v2-subagents",
          description: "Multi-agent v2; depth 3 lets each child spawn again.",
          threadConfig: { "agents.max_depth": 3 },
          steps: [
            {
              type: "turn",
              label: "spawn-nested-v2-subagents",
              prompt: SUBAGENT_V2_NESTED_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "subagent_v2_nested_approval",
      fileName: "subagent_v2_nested_approval.ndjson",
      description:
        "One root turn in approval-required mode whose multi-agent v2 subagent spawns a subagent that runs a command that needs approval.",
      runs: [
        {
          name: "spawn-nested-v2-subagent-needing-approval",
          description:
            "Depth 2 lets the first child spawn once. The grandchild inherits the root's approval policy, so its write asks the client for approval on the grandchild's native thread and turn.",
          threadConfig: { "agents.max_depth": 2 },
          turnDefaults: {
            approvalPolicy: "untrusted",
            sandboxPolicy: { type: "readOnly" },
          },
          steps: [
            {
              type: "turn",
              label: "spawn-nested-v2-subagent-needing-approval",
              prompt: SUBAGENT_V2_NESTED_APPROVAL_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "subagent_continue",
      fileName: "subagent_continue.ndjson",
      description:
        "A root turn spawns one native Codex subagent, then a later root turn resumes and messages the same child thread.",
      // gpt-5.6-luna still runs multi-agent v1, the only live source of collabAgentToolCall.
      model: "gpt-5.6-luna",
      runs: [
        {
          name: "continued-subagent",
          description:
            "The second root turn asks Codex to continue the subagent created by the first root turn.",
          steps: [
            {
              type: "turn",
              label: "spawn-subagent",
              prompt: SUBAGENT_CONTINUE_PROMPT,
            },
            {
              type: "turn",
              label: "continue-subagent",
              prompt: SUBAGENT_CONTINUE_PARENT_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "multi_turn",
      fileName: "multi_turn.ndjson",
      description: "One thread with two sequential user turns.",
      runs: [
        {
          name: "two-turns-same-thread",
          description: "Second turn starts after the first root turn completes.",
          steps: [
            {
              type: "turn",
              label: "first",
              prompt: MULTI_TURN_FIRST_PROMPT,
            },
            {
              type: "turn",
              label: "second",
              prompt: MULTI_TURN_SECOND_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "queued_turn",
      fileName: "queued_turn.ndjson",
      description: "A second user turn queued behind an active turn starts after it completes.",
      runs: [
        {
          name: "queued-second-turn",
          description:
            "The orchestrator holds the queued message until the first turn completes, so the provider sees two sequential turns.",
          steps: [
            { type: "turn", label: "first", prompt: MULTI_TURN_FIRST_PROMPT },
            { type: "turn", label: "queued", prompt: MULTI_TURN_SECOND_PROMPT },
          ],
        },
      ],
    },
    {
      name: "provider_thread_resume",
      fileName: "provider_thread_resume.ndjson",
      description:
        "One provider-native thread is started, completed, then resumed by thread id in a fresh app-server session.",
      runs: [
        {
          name: "resume-provider-thread",
          description:
            "First turn completes, the app-server runtime is restarted, thread/resume loads the existing provider thread, then a second turn completes.",
          steps: [
            {
              type: "turn",
              label: "first-before-resume",
              prompt: PROVIDER_THREAD_RESUME_FIRST_PROMPT,
            },
            {
              type: "turn",
              label: "second-after-resume",
              prompt: PROVIDER_THREAD_RESUME_SECOND_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "todo_list",
      fileName: "todo_list.ndjson",
      description: "One turn that asks Codex to emit progress through update_plan.",
      runs: [
        {
          name: "todo-list",
          description: "Default-mode turn that should surface turn/plan/updated notifications.",
          prompt: TODO_LIST_PROMPT,
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: readOnlyFullAccessSandbox(),
          },
          steps: [{ type: "turn", label: "todo-list", prompt: TODO_LIST_PROMPT }],
        },
      ],
    },
    {
      name: "web_search",
      fileName: "web_search.ndjson",
      description:
        "One turn with a native Codex webSearch item that should become normalized progress.",
      runs: [
        {
          name: "web-search",
          description: "Default-mode turn that should surface a webSearch item.",
          steps: [{ type: "turn", label: "web-search", prompt: WEB_SEARCH_PROMPT }],
        },
      ],
    },
    {
      name: "plan_questions",
      fileName: "plan_questions.ndjson",
      description: "One plan-mode turn that asks a structured clarifying question.",
      runs: [
        {
          name: "plan-questions",
          description: "Plan-mode turn intended to surface item/tool/requestUserInput.",
          prompt: PLAN_QUESTIONS_PROMPT,
          interactionMode: "plan",
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: readOnlyFullAccessSandbox(),
          },
          steps: [{ type: "turn", label: "plan-questions", prompt: PLAN_QUESTIONS_PROMPT }],
        },
      ],
    },
    {
      name: "proposed_plan",
      fileName: "proposed_plan.ndjson",
      description: "One plan-mode turn that emits a proposed plan document.",
      runs: [
        {
          name: "proposed-plan",
          description:
            "Plan-mode turn intended to surface item/plan/delta and completed plan item.",
          prompt: PROPOSED_PLAN_PROMPT,
          interactionMode: "plan",
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: readOnlyFullAccessSandbox(),
          },
          steps: [{ type: "turn", label: "proposed-plan", prompt: PROPOSED_PLAN_PROMPT }],
        },
      ],
    },
    {
      name: "message_steering",
      fileName: "message_steering.ndjson",
      description: "One active turn receives an immediate turn/steer request.",
      runs: [
        {
          name: "immediate-steer",
          description: "Start a turn, then immediately steer the active root turn.",
          steps: [
            {
              type: "steeredTurn",
              label: "steered",
              prompt: MESSAGE_STEERING_INITIAL_PROMPT,
              steer: MESSAGE_STEERING_STEER_PROMPT,
            },
          ],
        },
      ],
    },
    {
      name: "turn_interrupt",
      fileName: "turn_interrupt.ndjson",
      description: "One active turn is interrupted before it finishes naturally.",
      runs: [
        {
          name: "interrupt-active-turn",
          description: "Start a long-running turn, then send turn/interrupt.",
          prompt: TURN_INTERRUPT_PROMPT,
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: workspaceWriteSandbox(),
          },
          steps: [
            {
              type: "interruptedTurn",
              label: "interrupt-active-turn",
              prompt: TURN_INTERRUPT_PROMPT,
              interruptAfterMs: 1_500,
            },
          ],
        },
      ],
    },
    {
      name: "turn_interrupt_mid_tool",
      fileName: "turn_interrupt_mid_tool.ndjson",
      description:
        "One active turn is interrupted after Codex has already executed a local command.",
      runs: [
        {
          name: "interrupt-after-command-execution",
          description: "Start a turn, wait for command execution, then send turn/interrupt.",
          prompt: TURN_INTERRUPT_MID_TOOL_PROMPT,
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: workspaceWriteSandbox(),
          },
          steps: [
            {
              type: "interruptedTurn",
              label: "interrupt-after-command-execution",
              prompt: TURN_INTERRUPT_MID_TOOL_PROMPT,
              interruptAfterCommandExecutionStarted: true,
            },
          ],
        },
      ],
    },
    {
      name: "command_output_streaming",
      fileName: "command_output_streaming.ndjson",
      description: "One command prints over several seconds, so Codex streams its output deltas.",
      runs: [
        {
          name: "command-output-streaming",
          description: "Run a foreground command that prints a line a second.",
          prompt: COMMAND_OUTPUT_STREAMING_PROMPT,
          turnDefaults: {
            approvalPolicy: "never",
            sandboxPolicy: workspaceWriteSandbox(),
          },
          steps: [
            {
              type: "turn",
              label: "command-output-streaming",
              prompt: COMMAND_OUTPUT_STREAMING_PROMPT,
            },
          ],
        },
      ],
    },
  ];
}

export function recorderThreadConfigMetadata(scenario: ReplayScenario) {
  const keys = [...new Set(scenario.runs.flatMap((run) => Object.keys(run.threadConfig ?? {})))];
  return keys.length === 0 ? {} : { recorderThreadConfigKeys: keys };
}

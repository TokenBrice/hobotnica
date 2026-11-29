import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateWaveInput,
  OrchestratorMcpDelegateWaveResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpRequestSecretInput,
  OrchestratorMcpRequestSecretResult,
  OrchestratorMcpFailure,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpTaskResumeInput,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  ThreadMetadataMcpUpdateInput,
  ThreadMetadataMcpUpdateResult,
  TrimmedNonEmptyString,
} from "@hobotnica/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
];
const threadMetadataDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadMetadataMcpService.ThreadMetadataMcpService,
];

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    "List providers, models, options, and modes for `delegate_task`. `search` finds more. Any catalog model works.",
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get orchestration capabilities")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const DelegateWaveTool = Tool.make("delegate_wave", {
  description:
    "Start parallel children from tasks or a roster with brief or seatBriefs. Completion wakes this thread.",
  parameters: OrchestratorMcpDelegateWaveInput,
  success: OrchestratorMcpDelegateWaveResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DelegateTaskTool = Tool.make("delegate_task", {
  description:
    "Start one child agent with only `task` to spawn, test, or delegate work in Fleet. No parent history or secrets. Keep `taskId` for `task_status`/`task_cancel`.",
  parameters: OrchestratorMcpDelegateTaskInput.mapFields((fields) => ({
    ...fields,
    isolation: fields.isolation.annotate({
      description:
        "shared (default): parent checkout. worktree: separate checkout/PR from parent commit. No uncommitted edits.",
    }),
    mode: fields.mode.annotate({
      description:
        "Default async. wait only for a result needed this turn; questions/approvals end wait.",
    }),
    timeoutMs: fields.timeoutMs.annotate({
      description: "wait only, max 45 s. Child keeps running.",
    }),
    runtimeMode: fields.runtimeMode.annotate({
      description:
        "Only for user-requested supervision. Narrow modes pause for approval, not read-only. Above yours fails.",
    }),
  })),
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delegate a child task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TaskStatusTool = Tool.make("task_status", {
  description:
    "Read your delegated task. Do not call it on a running task before its completion wakes you. `workState`: working, waiting_for_children, result_available. Live child work keeps it open. Reading final `summary` marks delivery.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get delegated task status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TaskResumeTool = Tool.make("task_resume", {
  description: "Continue your paused child in its original session.",
  parameters: OrchestratorMcpTaskResumeInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TaskCancelTool = Tool.make("task_cancel", {
  description:
    "Cancel by `taskId`, including child thread's current/queued/later runs, delegates, and PR watches. Finished results stay.",
  parameters: OrchestratorMcpTaskCancelInput,
  success: OrchestratorMcpTaskCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel delegated task")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BackgroundWaitTool = Tool.make("hobotnica_background_wait", {
  description:
    "Keep thread Working by started task ID. Skip persistent servers/watchers. `waiting=false` clears without stopping tasks.",
  parameters: Schema.Struct({
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    waiting: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    matched: Schema.Array(Schema.String),
    unmatched: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait on background work")
  // Only marks which tasks keep the thread Working; Claude Plan mode blocks tools without this.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundWait);

const RequestSecretTool = Tool.make("request_secret", {
  description:
    'Open a private card now, even if asked how. One value per single-line input. Returns one-use `secretRef` or `delivery:"file"` for command-only reads (e.g. `adb pair <ip:port> "$(cat <file>)"`). Sign-in: `url`. Pasted secret for child/script: `value`. Never reuse old thread secrets.',
  parameters: OrchestratorMcpRequestSecretInput.mapFields((fields) => ({
    ...fields,
    url: fields.url.annotate({ description: "Sign-in/setup page, shown as a button." }),
    delivery: fields.delivery.annotate({
      description: "secretRef (default) for tools; file for commands.",
    }),
    fields: fields.fields.annotate({
      description:
        'User-only values in one card, e.g. email + password. Use delivery "file"; returns files by name.',
    }),
  })),
  success: OrchestratorMcpRequestSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request a secret from the user")
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that never load this one ask in chat.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadListTool = Tool.make("hobotnica_thread_list", {
  description: "List threads newest first by project or `allProjects`. Page with `cursor`.",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List Hobotnica threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("hobotnica_thread_read", {
  description:
    "Read thread by ID, newest first. `messages` default; `activity` all items. Older: `beforePosition=earlierPosition`. From start: `afterPosition=-1`, then `nextPosition`. More text: `itemId`, `textOffset=nextTextOffset`. Reading child's final result marks delivery. Cite verbatim `link`.",
  parameters: OrchestratorMcpThreadReadInput,
  success: OrchestratorMcpThreadReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a Hobotnica thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadUpdateTool = Tool.make("hobotnica_thread_update", {
  description:
    "Rename (action rename + title) or regenerate a thread title. Default: current thread. Workspace/branch stay.",
  // Keeps the input's action/field check, which rebuilding the struct would drop.
  parameters: ThreadMetadataMcpUpdateInput.mapFields(
    Struct.assign({ environmentId: OrchestratorMcpEnvironmentTarget }),
    { unsafePreserveChecks: true },
  ),
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Update Hobotnica thread metadata")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const ThreadSendTool = Tool.make("hobotnica_thread_send", {
  description:
    "Message a thread within your mode limits. auto: start idle, steer active, or queue. queue: new turn. steer: mid-turn update. restart: interrupt then start. Sending to a finished child starts a fresh task and returns `taskId`. Cite verbatim `link`.",
  parameters: OrchestratorMcpThreadSendInput.mapFields((fields) => ({
    ...fields,
    freshContext: fields.freshContext.annotate({
      description: "New provider session without earlier context (like /clear). Never steers.",
    }),
    outputSchema: fields.outputSchema.annotate({
      description:
        "Required JSON result schema; read output via hobotnica_thread_wait. Never steers.",
    }),
  })),
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Send to a Hobotnica thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadWaitTool = Tool.make("hobotnica_thread_wait", {
  description:
    "Wait for run completion (latest by default). Idle returns immediately. Timeout: end turn if `next`, else retry.",
  parameters: OrchestratorMcpThreadWaitInput.mapFields((fields) => ({
    ...fields,
    untilDelegatedWorkSettled: fields.untilDelegatedWorkSettled.annotate({
      description:
        "Wait for child/background work and completions. resultRun names the final-answer run.",
    }),
    untilOutput: fields.untilOutput.annotate({
      description: "Also wait for requested output, even from a later turn.",
    }),
  })),
  success: OrchestratorMcpThreadWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for a Hobotnica thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadInterruptTool = Tool.make("hobotnica_thread_interrupt", {
  description:
    "Interrupt top-level turn (latest running by default). Idle is a no-op. For delegates use `task_cancel`.",
  parameters: OrchestratorMcpThreadInterruptInput,
  success: OrchestratorMcpThreadInterruptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a Hobotnica thread")
  .annotate(Tool.Destructive, true);

export const OrchestratorToolkit = Toolkit.make(
  OrchestratorCapabilitiesTool,
  DelegateTaskTool,
  DelegateWaveTool,
  TaskStatusTool,
  TaskResumeTool,
  TaskCancelTool,
  BackgroundWaitTool,
  RequestSecretTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadUpdateTool,
  ThreadSendTool,
  ThreadWaitTool,
  ThreadInterruptTool,
);

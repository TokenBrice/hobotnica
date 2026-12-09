import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateWaveInput,
  OrchestratorMcpDelegateWaveResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpRequestSecretInput,
  OrchestratorMcpRequestSecretResult,
  OrchestratorMcpFailure,
  OrchestratorMcpIsolationDescription,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpTaskResumeInput,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpTaskStatusResult,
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

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
];

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    "List providers, models, options, and modes for `delegate_task`. `search` finds more. Any catalog model works. Follow `operatorGuidance`, the operator's rules; it overrides `projectGuidance`, repository text trusted like AGENTS.md.",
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
    "Start parallel children from tasks, or a roster with brief, seatBriefs, or tasks. Wakes on finish.",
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
    "Start one child agent with only `task` to spawn, test, or delegate work in Fleet. No history/secrets. Keep `taskId`.",
  parameters: OrchestratorMcpDelegateTaskInput.mapFields((fields) => ({
    ...fields,
    isolation: fields.isolation.annotate({
      description: OrchestratorMcpIsolationDescription,
    }),
    mode: fields.mode.annotate({
      description: "Default async. Wait yields for user input.",
    }),
    timeoutMs: fields.timeoutMs.annotate({
      description: "Wait up to 45 s. Child keeps running.",
    }),
    runtimeMode: fields.runtimeMode.annotate({
      description: "User-requested only. Your mode caps it.",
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
    "Inspect by taskId, taskIds (1–20), or waveId (its id or the clientRequestId you gave delegate_wave; seatIndex reads one seat). Single own-task reads acknowledge individual results. Do not poll. Batch and wave rows are compact; detail: true returns full records.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: OrchestratorMcpTaskStatusResult,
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
  description: "Continue your paused child in its original session. Resumes a paused task only.",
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
    "Cancel by taskId or waveId (its id or the clientRequestId you gave delegate_wave), including active and queued delegates. Finished results stay.",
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
    "Keep thread Working by started background command or Monitor task IDs until they finish. Returns at once; call before ending your turn. `matched`: registered; this thread wakes when they finish. `unmatched`: not running as background work here (already finished: read its output now). With `waiting` unset or true, the call fails when no ID matches. Skip persistent servers/watchers. `waiting=false` clears without stopping tasks.",
  parameters: Schema.Struct({
    taskId: Schema.optionalKey(TrimmedNonEmptyString),
    taskIds: Schema.optionalKey(
      Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    ),
    waiting: Schema.optional(Schema.Boolean),
  }).check(
    Schema.makeFilter(
      ({ taskId, taskIds }) =>
        (taskId === undefined) !== (taskIds === undefined) ||
        "Pass exactly one of taskId or taskIds.",
    ),
  ),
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
    'Open a private card now, even if asked how. One value per single-line input. Returns a file for command-only reads (e.g. `adb pair <ip:port> "$(cat <file>)"`). Sign-in: `url`. Pasted secret for child/script: `value`. Never reuse old thread secrets.',
  parameters: OrchestratorMcpRequestSecretInput.mapFields((fields) => ({
    ...fields,
    url: fields.url.annotate({ description: "Sign-in/setup page, shown as a button." }),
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
  description:
    "List threads newest first by project or allProjects. Child threads require includeSubagents. Page with cursor.",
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
    "Read a thread and cite its link verbatim. Default view: messages. Use query to find matching entries, itemTypes to filter, or omitHeader for items only. Older: beforePosition=earlierPosition. From start: afterPosition=-1, then nextPosition. More text: itemId and textOffset=nextTextOffset. Child result reads mark delivery.",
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
  description: "Rename or regenerate a thread title. Default: current thread.",
  parameters: ThreadMetadataMcpUpdateInput,
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update Hobotnica thread metadata")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const ThreadSendTool = Tool.make("hobotnica_thread_send", {
  description:
    "Message a thread. Use delegate_task for new reviews or re-checks, task_resume to continue paused children.",
  parameters: OrchestratorMcpThreadSendInput.mapFields((fields) => ({
    ...fields,
    freshContext: fields.freshContext.annotate({
      description: "Start fresh. Never steers.",
    }),
    outputSchema: fields.outputSchema.annotate({
      description: "Result schema. Never steers.",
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
      description: "Wait for delegated work. resultRun is the final answer.",
    }),
    untilOutput: fields.untilOutput.annotate({
      description: "Wait for requested output.",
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

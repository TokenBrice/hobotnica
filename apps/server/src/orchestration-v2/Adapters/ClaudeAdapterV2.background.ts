import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { OrchestrationV2PendingBackgroundTask } from "@hobotnica/contracts";

const CLAUDE_SLEEP_DURATION = String.raw`(?:\d[\w.]*|\$\(\([\d\s+*/%-]+\)\)|\$\{\w+(?::?[-=]\d[\w.]*)?\}|\$\w+)`;
const CLAUDE_SLEEP_TIMER_START = new RegExp(
  String.raw`^[ \t\n]*sleep[ \t]+(?:${CLAUDE_SLEEP_DURATION}|"${CLAUDE_SLEEP_DURATION}"|'\d[\w.]*')[ \t]*(?:$|;|&&|\n)`,
);
// Bash separates words only with spaces and tabs, so `\s` would read `true\rnpm` as `true`.
const CLAUDE_SLEEP_TIMER_REPORT = /^[ \t]*(?:$|(?:date|echo|printf|true|:)(?:[ \t]|$))/;

// A background command that only sleeps for a finite time, then at most prints the time or a
// note, is a timer the agent set to check back, which Claude wakes it for when it ends. Any other
// step (`sleep 5 && npm run dev`) may never end, so that command is not a timer.
export function isClaudeSleepTimer(command: string | undefined): boolean {
  const start = command === undefined ? null : CLAUDE_SLEEP_TIMER_START.exec(command);
  if (command === undefined || start === null) return false;
  const steps = splitClaudeSleepTimerSteps(command.slice(start[0].length));
  return steps !== undefined && steps.every((step) => CLAUDE_SLEEP_TIMER_REPORT.test(step));
}

// Splits at unquoted `;`, `&&` and newlines. Gives up on anything a report never needs that could
// run or hide another command: pipes, `||`, a lone `&`, subshells, heredocs, substitutions, `${…}`,
// `$'…'`, comments, and unbalanced quotes or escapes.
function splitClaudeSleepTimerSteps(tail: string): string[] | undefined {
  const steps: string[] = [];
  let step = "";
  let quote: string | undefined;
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index] ?? "";
    const next = tail[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'") quote = undefined;
      step += char;
      continue;
    }
    if (char === "\\") {
      if (next === "") return undefined;
      step += char + next;
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && "({'\"".includes(next) && next !== "")) return undefined;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      step += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ";" || char === "\n" || (char === "&" && next === "&")) {
      steps.push(step);
      step = "";
      if (char === "&") index++;
      continue;
    } else if (char === "&" ? next !== ">" && tail[index - 1] !== ">" : "|()<#".includes(char)) {
      return undefined;
    }
    step += char;
  }
  if (quote !== undefined) return undefined;
  steps.push(step);
  return steps;
}

// background_tasks_changed can include subagents already counted by their lifecycle.
const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([
  ["local_bash", "command"],
  ["mcp_task", "background_task"],
]);

// Claude Code 2.1.292 defers its goal Stop hook for these subagent types.
// local_bash tasks defer it through the opaque-task roster.
export const CLAUDE_GOAL_DEFERRING_TASK_TYPES: ReadonlySet<string> = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

// In the opaque-task roster only an mcp_task is a background_task, and Claude Code 2.1.355 runs its
// goal check while one is still going.
export function defersClaudeGoalCheck(task: OrchestrationV2PendingBackgroundTask): boolean {
  return task.kind !== "background_task";
}

function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

export function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  // Only the launching Monitor tool distinguishes a local_bash Monitor from background Bash.
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  // Undeclared SDK field: the subagent whose own background work this is.
  readonly parentTaskId: unknown;
  readonly toolUseId: string | undefined;
}): OrchestrationV2PendingBackgroundTask {
  return {
    taskId: input.taskId,
    kind: input.startedByMonitor
      ? "monitor"
      : ((input.taskType === null
          ? undefined
          : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task"),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? { description: input.description }
      : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim().length > 0
      ? { parentTaskId: input.parentTaskId }
      : {}),
    ...(input.toolUseId === undefined ? {} : { nativeItemId: input.toolUseId }),
  };
}

export function claudeTaskTypeFromSdkMessage(message: SDKMessage): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const taskType = Reflect.get(message, "task_type");
  return typeof taskType === "string" ? taskType : null;
}

export function isClaudeNonSubagentTask(message: SDKMessage): boolean {
  return isClaudeOpaqueBackgroundTaskType(claudeTaskTypeFromSdkMessage(message));
}

// A `context: fork` skill's task_started names no tool call; its frames use this parent id instead.
export function claudeForkedSkillToolUseId(
  message: Extract<SDKMessage, { readonly type: "system"; readonly subtype: "task_started" }>,
): string | undefined {
  const skill = message.description.trim();
  return message.tool_use_id === undefined &&
    message.task_type === "local_agent" &&
    (message.spawn_depth ?? 1) <= 1 &&
    skill.length > 1 &&
    skill.startsWith("/")
    ? `forked-command-${skill.slice(1)}`
    : undefined;
}

export function isClaudeBackgroundTasksChangedMessage(message: SDKMessage): boolean {
  return message.type === "system" && (message.subtype as string) === "background_tasks_changed";
}

export function isClaudeTurnStartMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

export function isClaudeRootTurnFrame(message: SDKMessage): boolean {
  return (
    isClaudeTurnStartMessage(message) ||
    ((message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id == null)
  );
}

// One stable id per native thread: a new ScheduleWakeup replaces the pending one.
export const CLAUDE_SCHEDULED_WAKEUP_TASK: OrchestrationV2PendingBackgroundTask = {
  taskId: "claude-scheduled-wakeup",
  kind: "background_task",
  description: "Scheduled wakeup",
};

// Claude Code jitters one-shot wakeups early but never before the requested time, which is at
// most 60 s before the minute-rounded scheduledFor it reports; the rest is slack.
export const CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS = 120_000;

// The CLI answers a control request such as setModel with a replayed local-command user frame.
// It belongs to no turn, so on an idle session it is not the start of a wake.
export function isClaudeLocalCommandEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  const content = message.message.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

export function claudePendingBackgroundTasksFromRoster(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  awaitedTaskIds: ReadonlySet<string>,
  userActionTaskIds?: ReadonlySet<string>,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return Array.from(roster.values(), (task) =>
    awaitedTaskIds.has(task.taskId)
      ? {
          ...task,
          awaited: true as const,
          ...(userActionTaskIds?.has(task.taskId) ? { needsUserAction: true as const } : {}),
        }
      : task,
  );
}

export function parseClaudeBackgroundTaskEntry(
  entry: unknown,
  monitorTasks: ReadonlyMap<string, unknown>,
  toolUseIds: ReadonlyMap<string, string>,
): OrchestrationV2PendingBackgroundTask | null {
  if (entry === null || typeof entry !== "object") {
    return null;
  }
  const taskId = Reflect.get(entry, "task_id");
  if (typeof taskId !== "string" || taskId.length === 0) {
    return null;
  }
  const rawTaskType = Reflect.get(entry, "task_type");
  const taskType = typeof rawTaskType === "string" ? rawTaskType : null;
  if (!isClaudeOpaqueBackgroundTaskType(taskType)) {
    return null;
  }
  const description = Reflect.get(entry, "description");
  return claudePendingBackgroundTask({
    taskId,
    taskType,
    startedByMonitor: monitorTasks.has(taskId),
    description: typeof description === "string" ? description : undefined,
    parentTaskId: Reflect.get(entry, "parent_task_id"),
    toolUseId: toolUseIds.get(taskId),
  });
}

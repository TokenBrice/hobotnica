import type { WireOrchestrationV2TurnItemStatus } from "@hobotnica/contracts/cockpitWireTypes";

import {
  ANTIGRAVITY_MCP_TITLE_PATTERN,
  HISTORICAL_MCP_TOOL_NAMES,
  KNOWN_HOBOTNICA_TOOLS,
  MCP_SERVER_ALIASES,
} from "./mcpIdentity.ts";

type HobotnicaMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "task-resume"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-cleanup"
  | "worktree-add-repo"
  | "checkpoint-diff"
  | "verify-gate"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "tool-search";

interface HobotnicaMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "hobotnica" | "browser" | "pull-request";
  readonly summaryAction: HobotnicaMcpToolSummaryAction;
}

function tool(
  labels: HobotnicaMcpToolDefinition["labels"],
  summaryAction: HobotnicaMcpToolSummaryAction,
  icon: HobotnicaMcpToolDefinition["icon"] = "hobotnica",
  displayName = `${labels[0]} ${labels[3]}`,
): HobotnicaMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

const HOBOTNICA_MCP_TOOLS: Readonly<Record<string, HobotnicaMcpToolDefinition>> = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Check", "Checking", "Checked", "model capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  delegate_wave: tool(["Delegate", "Delegating", "Delegated", "a wave of tasks"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  task_resume: tool(["Resume", "Resuming", "Resumed", "a delegated task"], "task-resume"),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "Hobotnica threads"], "thread-create"),
  hobotnica_thread_list: tool(["List", "Listing", "Listed", "Hobotnica threads"], "thread-list"),
  hobotnica_thread_read: tool(["Read", "Reading", "Read", "a thread"], "thread-read"),
  hobotnica_thread_send: tool(["Send", "Sending", "Sent", "to a Hobotnica thread"], "thread-send"),
  hobotnica_thread_wait: tool(["Wait for", "Waiting for", "Waited for", "a thread"], "thread-wait"),
  hobotnica_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  hobotnica_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a Hobotnica thread"],
    "thread-interrupt",
  ),
  hobotnica_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  hobotnica_worktree_cleanup: tool(
    ["Clean up", "Cleaning up", "Cleaned up", "a merged worktree"],
    "worktree-cleanup",
  ),
  hobotnica_worktree_add_repo: tool(
    ["Attach", "Attaching", "Attached", "a worktree repository"],
    "worktree-add-repo",
  ),
  hobotnica_checkpoint_diff: tool(
    ["Read", "Reading", "Read", "a checkpoint diff"],
    "checkpoint-diff",
  ),
  hobotnica_verify_gate_list: tool(
    ["List", "Listing", "Listed", "verification gates"],
    "verify-gate",
  ),
  hobotnica_verify_gate: tool(["Verify", "Verifying", "Verified", "a gate"], "verify-gate"),
  hobotnica_worktree_status: tool(
    ["Get", "Getting", "Got", "thread worktree status"],
    "worktree-status",
  ),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(["Open", "Opening", "Opened", "a preview page"], "browser", "browser"),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_fill: tool(["Fill", "Filling", "Filled", "a field in the preview"], "browser", "browser"),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_configure: tool(
    ["Configure", "Configuring", "Configured", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording: tool(
    ["Record", "Recording", "Recorded", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  hobotnica_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  hobotnica_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  hobotnica_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  hobotnica_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  hobotnica_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  hobotnica_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  hobotnica_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  hobotnica_queue_reorder: tool(
    ["Reorder", "Reordering", "Reordered", "a queued run"],
    "queue-reorder",
  ),
  hobotnica_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  hobotnica_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  hobotnica_pending_request_read: tool(
    ["Read", "Reading", "Read", "pending questions"],
    "question-read",
  ),
  hobotnica_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  hobotnica_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  hobotnica_thread_configure: tool(
    ["Update", "Updating", "Updated", "thread model settings"],
    "thread-configure",
  ),
  hobotnica_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  hobotnica_thread_fork: tool(
    ["Fork", "Forking", "Requested a fork of", "this thread"],
    "thread-fork",
  ),
  hobotnica_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  hobotnica_thread_search: tool(
    ["Search", "Searching", "Searched", "thread content"],
    "thread-search",
  ),
  hobotnica_thread_transfers: tool(
    ["Read", "Reading", "Read", "thread transfers"],
    "thread-transfers",
  ),
  hobotnica_thread_organize: tool(
    ["Organize", "Organizing", "Organized", "a thread"],
    "thread-organize",
  ),
  hobotnica_thread_update: tool(
    ["Update", "Updating", "Updated", "Hobotnica thread metadata"],
    "thread-update",
  ),
  hobotnica_worktree_list: tool(
    ["List", "Listing", "Listed", "workspace branches"],
    "worktree-list",
  ),
  hobotnica_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  hobotnica_preview_close: tool(
    ["Close", "Closing", "Closed", "a preview tab"],
    "browser",
    "browser",
  ),
  hobotnica_thread_launch: tool(
    ["Launch", "Launching", "Launched", "a project thread"],
    "thread-create",
  ),
  hobotnica_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  hobotnica_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  hobotnica_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  hobotnica_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  hobotnica_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  hobotnica_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  hobotnica_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  hobotnica_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  hobotnica_thread_send_attachments: tool(
    ["Send", "Sending", "Sent", "attachments"],
    "attachment-send",
  ),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  tool_search: tool(["Search", "Searching", "Searched", "Hobotnica tools"], "tool-search"),
};

function isKnownPresentationTool(candidate: string): boolean {
  return (
    KNOWN_HOBOTNICA_TOOLS.has(candidate) ||
    HISTORICAL_MCP_TOOL_NAMES.has(candidate) ||
    Object.hasOwn(HOBOTNICA_MCP_TOOLS, candidate)
  );
}

function normalizeHobotnicaMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

interface ParsedMcpToolName {
  readonly toolId: string;
  readonly hasExplicitPrefix: boolean;
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, ParsedMcpToolName | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveHobotnicaMcpToolName(value: string): ParsedMcpToolName | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseHobotnicaMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseHobotnicaMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

function prefixedTool(toolId: string | undefined): ParsedMcpToolName | null {
  return toolId ? { toolId, hasExplicitPrefix: true } : null;
}

// Check bare tools first so GLM's `hobotnica_thread_read` keeps its full name.
function parseHobotnicaMcpToolName(value: string): ParsedMcpToolName | null {
  const label = normalizeHobotnicaMcpToolLabel(value);
  if (isKnownPresentationTool(label)) {
    return { toolId: label, hasExplicitPrefix: false };
  }

  const antigravity = ANTIGRAVITY_MCP_TITLE_PATTERN.exec(label);
  if (antigravity) return prefixedTool(antigravity.groups?.tool);

  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/iu.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined && MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? prefixedTool(tool)
      : null;
  }

  const namespaceMatch = /^@?(?:hobotnica[-_]direct|hobotnica)(?:[.:/]|\s*·\s*)(?<tool>.+)$/iu.exec(
    label,
  );
  if (namespaceMatch) return prefixedTool(namespaceMatch.groups?.tool);

  const prefixed = /^(?:@|mcp[-_]{1,2})?hobotnica(?:[-_]direct)?(?:__|[-_.:/ ])(?<tool>.+)$/iu.exec(
    label,
  );
  const candidate = prefixed?.groups?.tool;
  if (candidate !== undefined && isKnownPresentationTool(candidate)) return prefixedTool(candidate);

  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^hobotnica-/iu.test(label)) return null;
  let longest: string | undefined;
  for (const tool of Object.keys(HOBOTNICA_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return prefixedTool(longest);
}

export function resolveHobotnicaMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? undefined : resolveHobotnicaMcpToolName(toolName)?.toolId;
  return name !== undefined && Object.hasOwn(HOBOTNICA_MCP_TOOLS, name) ? name : null;
}

export function isHobotnicaMcpToolName(name: string): boolean {
  return resolveHobotnicaMcpToolName(name) !== null;
}

type McpToolInput = Readonly<Record<string, unknown>>;

export function parseMcpToolInput(input: unknown): McpToolInput | undefined {
  let value = input;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as McpToolInput)
    : undefined;
}

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  preview_recording: (action) => `preview_recording_${action}`,
  watch_pull_request: (action) => (action === "unwatch" ? "unwatch_pull_request" : undefined),
  hobotnica_queue: (action) => `hobotnica_queue_${action}`,
  hobotnica_pending_request: (action) => `hobotnica_pending_request_${action}`,
  hobotnica_thread_transfer: (action) =>
    ({
      fork: "hobotnica_thread_fork",
      merge_back: "hobotnica_thread_merge_back",
      status: "hobotnica_thread_transfers",
    })[action],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveHobotnicaMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): HobotnicaMcpToolDefinition | null {
  const name = resolveHobotnicaMcpToolId(toolName);
  if (name === null) return null;
  const args = parseMcpToolInput(input);
  const action = args?.action;
  if (typeof action === "string") {
    const actionTool = Object.hasOwn(ACTION_TOOLS, name) ? ACTION_TOOLS[name]?.(action) : undefined;
    if (actionTool !== undefined && Object.hasOwn(HOBOTNICA_MCP_TOOLS, actionTool)) {
      return HOBOTNICA_MCP_TOOLS[actionTool]!;
    }
  } else if (name === "hobotnica_thread_configure" && args?.modelSelection === undefined) {
    return HOBOTNICA_MCP_TOOLS.hobotnica_thread_configuration!;
  }
  return HOBOTNICA_MCP_TOOLS[name]!;
}

function humanizeUnknownMcpTool(toolId: string): string {
  const cleaned = toolId
    .replace(/^hobotnica[-_]/iu, "")
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length === 0 ? "Tool" : cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function resolveHobotnicaMcpToolLabel(
  name: string,
  input?: unknown,
  status?: WireOrchestrationV2TurnItemStatus,
): string | null {
  const definition = resolveHobotnicaMcpToolDefinition(name, input);
  if (definition) {
    const [action, running, completed, detail] = definition.labels;
    const verb =
      status === "running" || status === "pending"
        ? running
        : status === "completed"
          ? completed
          : action;
    return `${verb} ${detail.replace(/^(?:a|an|the) /u, "")}`;
  }
  const parsed = resolveHobotnicaMcpToolName(name);
  return parsed?.hasExplicitPrefix ? humanizeUnknownMcpTool(parsed.toolId) : null;
}

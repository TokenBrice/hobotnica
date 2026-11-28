import type {
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ErrorTurnItem,
  WireOrchestrationV2FileChangeTurnItem,
  WireOrchestrationV2FileSearchTurnItem,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2WebSearchTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  FileDiff,
  Globe,
  Info,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { Suspense, lazy, memo, useEffect, useState } from "react";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  resolvePreferredEditor,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

const HtmlRenderFrame = lazy(() =>
  import("./HtmlRenderFrame.tsx").then((mod) => ({ default: mod.HtmlRenderFrame })),
);

export interface CommandRowProps {
  readonly threadId: string;
  readonly sourceThreadId?: string | null | undefined;
  readonly item: WireOrchestrationV2TurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly labelOverride?: string | undefined;
  readonly subtle?: boolean | undefined;
  readonly showRawToolName?: boolean | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
}

type McpToolLabels = readonly [action: string, running: string, completed: string];

const HOBOTNICA_MCP_TOOL_LABELS: Readonly<Record<string, McpToolLabels>> = {
  orchestrator_capabilities: [
    "Check model capabilities",
    "Checking model capabilities",
    "Checked model capabilities",
  ],
  delegate_task: ["Delegate child task", "Delegating child task", "Delegated child task"],
  task_status: [
    "Check delegated task status",
    "Checking delegated task status",
    "Checked delegated task status",
  ],
  task_cancel: ["Cancel delegated task", "Canceling delegated task", "Canceled delegated task"],
  request_secret: ["Ask for secret", "Asking for secret", "Asked for secret"],
  create_threads: ["Create threads", "Creating threads", "Created threads"],
  hobotnica_thread_launch: [
    "Launch project thread",
    "Launching project thread",
    "Launched project thread",
  ],
  hobotnica_thread_list: ["List threads", "Listing threads", "Listed threads"],
  hobotnica_thread_read: ["Read thread", "Reading thread", "Read thread"],
  hobotnica_thread_send: ["Send to thread", "Sending to thread", "Sent to thread"],
  hobotnica_thread_wait: ["Wait for thread", "Waiting for thread", "Waited for thread"],
  hobotnica_background_wait: [
    "Update background waits",
    "Updating background waits",
    "Updated background waits",
  ],
  hobotnica_thread_interrupt: ["Interrupt thread", "Interrupting thread", "Interrupted thread"],
  hobotnica_thread_search: ["Search threads", "Searching threads", "Searched threads"],
  hobotnica_thread_configuration: [
    "Read thread configuration",
    "Reading thread configuration",
    "Read thread configuration",
  ],
  hobotnica_thread_configure: [
    "Update thread model settings",
    "Updating thread model settings",
    "Updated thread model settings",
  ],
  hobotnica_thread_transfer: [
    "Manage thread transfer",
    "Managing thread transfer",
    "Managed thread transfer",
  ],
  hobotnica_thread_fork: ["Fork thread", "Forking thread", "Forked thread"],
  hobotnica_thread_merge_back: [
    "Merge thread context",
    "Merging thread context",
    "Merged thread context",
  ],
  hobotnica_thread_transfers: [
    "Read thread transfers",
    "Reading thread transfers",
    "Read thread transfers",
  ],
  hobotnica_thread_organize: ["Organize thread", "Organizing thread", "Organized thread"],
  hobotnica_thread_update: ["Update thread", "Updating thread", "Updated thread"],
  hobotnica_worktree_handoff: [
    "Hand off to git worktree",
    "Handing off to git worktree",
    "Handed off to git worktree",
  ],
  hobotnica_worktree_status: [
    "Check worktree status",
    "Checking worktree status",
    "Checked worktree status",
  ],
  hobotnica_worktree_list: [
    "List workspace branches",
    "Listing workspace branches",
    "Listed workspace branches",
  ],
  hobotnica_queue: [
    "Manage queued messages",
    "Managing queued messages",
    "Managed queued messages",
  ],
  hobotnica_queue_list: [
    "List queued messages",
    "Listing queued messages",
    "Listed queued messages",
  ],
  hobotnica_queue_read: ["Read queued message", "Reading queued message", "Read queued message"],
  hobotnica_queue_edit: ["Edit queued message", "Editing queued message", "Edited queued message"],
  hobotnica_queue_cancel: ["Cancel queued run", "Canceling queued run", "Canceled queued run"],
  hobotnica_queue_reorder: ["Reorder queued run", "Reordering queued run", "Reordered queued run"],
  hobotnica_queue_promote_to_steer: [
    "Steer with queued message",
    "Steering with queued message",
    "Steered with queued message",
  ],
  hobotnica_pending_request: [
    "Handle pending questions",
    "Handling pending questions",
    "Handled pending questions",
  ],
  hobotnica_pending_request_list: [
    "List pending questions",
    "Listing pending questions",
    "Listed pending questions",
  ],
  hobotnica_pending_request_read: [
    "Read pending questions",
    "Reading pending questions",
    "Read pending questions",
  ],
  hobotnica_pending_request_respond: [
    "Answer pending questions",
    "Answering pending questions",
    "Answered pending questions",
  ],
  hobotnica_submit_output: ["Submit result", "Submitting result", "Submitted result"],
  hobotnica_project_list: ["List projects", "Listing projects", "Listed projects"],
  hobotnica_project_read: ["Read project", "Reading project", "Read project"],
  hobotnica_project_create: ["Register project", "Registering project", "Registered project"],
  hobotnica_project_update: ["Update project", "Updating project", "Updated project"],
  hobotnica_project_delete: ["Delete project", "Deleting project", "Deleted project"],
  hobotnica_project_clone: ["Clone repository", "Cloning repository", "Cloned repository"],
  hobotnica_attachment_prepare_upload: [
    "Prepare attachment upload",
    "Preparing attachment upload",
    "Prepared attachment upload",
  ],
  hobotnica_attachment_discard: [
    "Discard pending attachment",
    "Discarding pending attachment",
    "Discarded pending attachment",
  ],
  hobotnica_thread_send_attachments: [
    "Send attachments",
    "Sending attachments",
    "Sent attachments",
  ],
  hobotnica_preview_list: ["List preview tabs", "Listing preview tabs", "Listed preview tabs"],
  hobotnica_preview_close: ["Close preview tab", "Closing preview tab", "Closed preview tab"],
  preview_status: [
    "Check preview browser status",
    "Checking preview browser status",
    "Checked preview browser status",
  ],
  preview_open: ["Open preview page", "Opening preview page", "Opened preview page"],
  preview_navigate: [
    "Navigate preview browser",
    "Navigating preview browser",
    "Navigated preview browser",
  ],
  preview_dialog: [
    "Respond to preview dialog",
    "Responding to preview dialog",
    "Responded to preview dialog",
  ],
  preview_snapshot: ["Snapshot preview page", "Taking preview snapshot", "Took preview snapshot"],
  preview_act: ["Use preview browser", "Using preview browser", "Used preview browser"],
  preview_click: [
    "Click in preview browser",
    "Clicking in preview browser",
    "Clicked in preview browser",
  ],
  preview_press: [
    "Press key in preview browser",
    "Pressing key in preview browser",
    "Pressed key in preview browser",
  ],
  preview_type: [
    "Type in preview browser",
    "Typing in preview browser",
    "Typed in preview browser",
  ],
  preview_hover: [
    "Hover in preview browser",
    "Hovering in preview browser",
    "Hovered in preview browser",
  ],
  preview_select: [
    "Choose option in preview browser",
    "Choosing option in preview browser",
    "Chose option in preview browser",
  ],
  preview_drag: [
    "Drag in preview browser",
    "Dragging in preview browser",
    "Dragged in preview browser",
  ],
  preview_upload: [
    "Upload files to preview browser",
    "Uploading files to preview browser",
    "Uploaded files to preview browser",
  ],
  preview_scroll: [
    "Scroll preview browser",
    "Scrolling preview browser",
    "Scrolled preview browser",
  ],
  preview_resize: ["Resize preview browser", "Resizing preview browser", "Resized preview browser"],
  preview_evaluate: [
    "Evaluate script in preview browser",
    "Evaluating script in preview browser",
    "Evaluated script in preview browser",
  ],
  preview_wait_for: [
    "Wait for preview page",
    "Waiting for preview page",
    "Waited for preview page",
  ],
  preview_set_appearance: [
    "Set preview appearance",
    "Setting preview appearance",
    "Set preview appearance",
  ],
  preview_recording_start: [
    "Start preview recording",
    "Starting preview recording",
    "Started preview recording",
  ],
  preview_recording_stop: [
    "Stop preview recording",
    "Stopping preview recording",
    "Stopped preview recording",
  ],
  link_pull_request: ["Link pull request", "Linking pull request", "Linked pull request"],
  link_pull_requests: ["Link pull requests", "Linking pull requests", "Linked pull requests"],
  unlink_pull_request: ["Unlink pull request", "Unlinking pull request", "Unlinked pull request"],
  unlink_pull_requests: [
    "Unlink pull requests",
    "Unlinking pull requests",
    "Unlinked pull requests",
  ],
  list_thread_pull_requests: [
    "Check linked pull requests",
    "Checking linked pull requests",
    "Checked linked pull requests",
  ],
  watch_pull_request: ["Watch pull request", "Watching pull request", "Watching pull request"],
  unwatch_pull_request: [
    "Stop watching pull request",
    "Unwatching pull request",
    "Stopped watching pull request",
  ],
  pull_request_read: ["Read pull request", "Reading pull request", "Read pull request"],
  pull_request_list: ["List pull requests", "Listing pull requests", "Listed pull requests"],
  pull_request_create: ["Open pull request", "Opening pull request", "Opened pull request"],
  pull_request_update: ["Update pull request", "Updating pull request", "Updated pull request"],
  pull_request_respond: [
    "Respond on pull request",
    "Responding on pull request",
    "Responded on pull request",
  ],
  pull_request_review: ["Review pull request", "Reviewing pull request", "Reviewed pull request"],
  pull_request_merge: ["Merge pull request", "Merging pull request", "Merged pull request"],
  ci_logs: ["Read CI logs", "Reading CI logs", "Read CI logs"],
  ci_rerun: ["Re-run CI", "Re-running CI", "Re-ran CI"],
  list_issues: ["List issues", "Listing issues", "Listed issues"],
  read_issue: ["Read issue", "Reading issue", "Read issue"],
  create_issue: ["File issue", "Filing issue", "Filed issue"],
  comment_on_issue: ["Comment on issue", "Commenting on issue", "Commented on issue"],
  set_issue_state: ["Change issue state", "Changing issue state", "Changed issue state"],
  link_issue: ["Link issue", "Linking issue", "Linked issue"],
  unlink_issue: ["Unlink issue", "Unlinking issue", "Unlinked issue"],
  list_thread_issues: ["Check linked issues", "Checking linked issues", "Checked linked issues"],
  html_preview: ["Preview HTML page", "Previewing HTML page", "Previewed HTML page"],
  html_render: ["Render HTML page", "Rendering HTML page", "Rendered HTML page"],
  send_to_user: ["Send message", "Sending message", "Sent message"],
  tool_search: ["Search tools", "Searching tools", "Searched tools"],
};

const MCP_SERVER_ALIASES = new Set(["hobotnica", "hobotnica-direct", "hobotnica_direct"]);

const ACTION_TOOL_RESOLVERS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  hobotnica_queue: (action) => `hobotnica_queue_${action}`,
  hobotnica_pending_request: (action) => `hobotnica_pending_request_${action}`,
  hobotnica_thread_transfer: (action) =>
    ({
      fork: "hobotnica_thread_fork",
      merge_back: "hobotnica_thread_merge_back",
      status: "hobotnica_thread_transfers",
    })[action],
};

function parseInputRecord(input: unknown): Readonly<Record<string, unknown>> | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "object" && !Array.isArray(input)) {
    return input as Readonly<Record<string, unknown>>;
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Readonly<Record<string, unknown>>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseHobotnicaMcpToolName(
  rawValue: string,
): { readonly toolId: string; readonly hasExplicitPrefix: boolean } | null {
  const label = rawValue.replace(/\s+(?:complete|completed)\s*$/iu, "").trim();
  if (label.length === 0) return null;

  // Check exact known names before server-prefix stripping so bare `hobotnica_*` tools stay intact.
  if (Object.hasOwn(HOBOTNICA_MCP_TOOL_LABELS, label)) {
    return { toolId: label, hasExplicitPrefix: false };
  }

  const antigravityMatch = /^Run mcp_hobotnica_(?<tool>[A-Za-z0-9_]+)\??$/u.exec(label);
  if (antigravityMatch?.groups?.tool) {
    return { toolId: antigravityMatch.groups.tool, hasExplicitPrefix: true };
  }

  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/iu.exec(label);
  if (mcpMatch?.groups?.server && mcpMatch.groups.tool) {
    if (MCP_SERVER_ALIASES.has(mcpMatch.groups.server.toLowerCase())) {
      return { toolId: mcpMatch.groups.tool, hasExplicitPrefix: true };
    }
    return null;
  }

  const namespaceMatch =
    /^(?<server>hobotnica[-_]direct|hobotnica)(?:[.:/]|\s*·\s*)(?<tool>.+)$/iu.exec(label);
  if (namespaceMatch?.groups?.tool) {
    return { toolId: namespaceMatch.groups.tool, hasExplicitPrefix: true };
  }

  const prefixedMatch =
    /^(?:@|mcp[-_]{1,2})?hobotnica(?:[-_]direct)?(?:__|[-_.:/ ])(?<tool>.+)$/iu.exec(label);
  if (prefixedMatch?.groups?.tool) {
    const candidate = prefixedMatch.groups.tool;
    if (Object.hasOwn(HOBOTNICA_MCP_TOOL_LABELS, candidate)) {
      return { toolId: candidate, hasExplicitPrefix: true };
    }
  }

  if (/^hobotnica-/iu.test(label)) {
    let longest: string | null = null;
    for (const toolId of Object.keys(HOBOTNICA_MCP_TOOL_LABELS)) {
      if (label.endsWith(`_${toolId}`) && toolId.length > (longest?.length ?? 0)) {
        longest = toolId;
      }
    }
    if (longest !== null) {
      return { toolId: longest, hasExplicitPrefix: true };
    }
  }

  return null;
}

function humanizeUnknownMcpTool(toolId: string): string {
  const cleaned = toolId
    .replace(/^hobotnica[-_]/iu, "")
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length === 0) return "Tool";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function resolveHobotnicaMcpToolLabel(
  toolName: string | null | undefined,
  input?: unknown,
  status?: WireOrchestrationV2TurnItem["status"],
): string | null {
  if (!toolName) return null;
  const parsed = parseHobotnicaMcpToolName(toolName);
  if (parsed === null) return null;

  const inputRecord = parseInputRecord(input);
  let resolvedId = parsed.toolId;

  const action = inputRecord?.action;
  if (typeof action === "string") {
    const mapped = ACTION_TOOL_RESOLVERS[resolvedId]?.(action);
    if (mapped && Object.hasOwn(HOBOTNICA_MCP_TOOL_LABELS, mapped)) {
      resolvedId = mapped;
    }
  } else if (
    resolvedId === "hobotnica_thread_configure" &&
    inputRecord?.modelSelection === undefined
  ) {
    resolvedId = "hobotnica_thread_configuration";
  }

  const labels = HOBOTNICA_MCP_TOOL_LABELS[resolvedId];
  if (labels) {
    if (status === "running" || status === "pending") return labels[1];
    if (status === "completed") return labels[2];
    return labels[0];
  }

  return parsed.hasExplicitPrefix ? humanizeUnknownMcpTool(resolvedId) : null;
}

export function resolveDynamicToolDisplayLabel(
  item: WireOrchestrationV2DynamicToolTurnItem,
  options?: {
    readonly labelOverride?: string | undefined;
    readonly showRawToolName?: boolean | undefined;
    readonly includeInputDetail?: boolean | undefined;
  },
): string {
  if (options?.labelOverride) return options.labelOverride;
  if (options?.showRawToolName) return item.title || item.toolName || "Tool";

  const trimmedTitle = item.title?.trim() ?? "";
  const trimmedToolName = item.toolName?.trim() ?? "";

  if (trimmedTitle.length > 0 && parseHobotnicaMcpToolName(trimmedTitle) === null) {
    return trimmedTitle;
  }

  const resolvedMcp = resolveHobotnicaMcpToolLabel(
    trimmedToolName || trimmedTitle,
    item.input,
    item.status,
  );
  if (resolvedMcp !== null) {
    if (options?.includeInputDetail) {
      const inputRecord = parseInputRecord(item.input);
      const detailTitle = typeof inputRecord?.title === "string" ? inputRecord.title.trim() : "";
      const detailRole = typeof inputRecord?.role === "string" ? inputRecord.role.trim() : "";
      if (detailTitle.length > 0) return `${resolvedMcp} · ${detailTitle}`;
      if (detailRole.length > 0) return `${resolvedMcp} · ${detailRole}`;
    }
    return resolvedMcp;
  }

  return trimmedTitle || trimmedToolName || "Tool";
}

function workLogTriggerClass(options: {
  readonly failed?: boolean;
  readonly running?: boolean;
  readonly expanded?: boolean;
  readonly subtle?: boolean;
}): string {
  const tone = options.failed
    ? "text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)]/60"
    : options.running
      ? "text-[var(--status-working)] hover:bg-[var(--surface-hover)]"
      : options.expanded
        ? "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
        : options.subtle
          ? "text-[var(--ink-muted)]/85 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]";
  return `flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[13px] ${tone}`;
}

const EXPANDED_PANEL_CLASS =
  "mt-1 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2.5";

const FAILED_BADGE_CLASS =
  "shrink-0 rounded-sm bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--status-failed)]";

function formatJsonPreview(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function ViewedImagePreview({
  threadId,
  path,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly path: string;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [url, setUrl] = useState<string | null>(null);
  const fileName = path.split(/[\\/]/u).at(-1) || path;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints signed media asset URL when expanded image preview mounts
  useEffect(() => {
    let cancelled = false;
    void mintAssetUrl({
      resource: {
        _tag: "media-file",
        threadId,
        path,
      },
    })
      .then((result) => {
        if (!cancelled) setUrl(result.relativeUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mintAssetUrl, path, threadId]);

  if (url === null) {
    return (
      <p className="font-mono text-[11px] text-[var(--ink-muted)]">Loading image {fileName}...</p>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenImage([{ src: url, name: fileName, sourcePath: path }], 0)}
      className="block cursor-pointer overflow-hidden rounded-md border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] hover:border-[var(--hairline-strong)]"
    >
      <img src={url} alt={fileName} className="max-h-60 max-w-full object-contain" />
    </button>
  );
}

function CommandExecutionExpanded({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2CommandExecutionTurnItem;
}) {
  const subscribeCommandOutput = useCockpitStore((state) => state.subscribeCommandOutput);
  const unsubscribeCommandOutput = useCockpitStore((state) => state.unsubscribeCommandOutput);
  const liveOutput = useCockpitStore((state) => state.commandOutputsByItemId[item.id] ?? null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to live command output stream only while row is expanded
  useEffect(() => {
    subscribeCommandOutput(threadId, item.id);
    return () => {
      unsubscribeCommandOutput(item.id);
    };
  }, [item.id, subscribeCommandOutput, threadId, unsubscribeCommandOutput]);

  const text = liveOutput?.text ?? item.output ?? "";
  const isTruncated = liveOutput?.truncated ?? false;

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 font-mono text-[11.5px]`}>
      <div className="break-all text-[var(--ink-secondary)]">
        <span className="select-none text-[var(--ink-muted)]">$ </span>
        <span className="text-[var(--ink-primary)]">{item.input}</span>
      </div>
      {text.length > 0 ? (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-canvas)] p-2 text-[11px] leading-relaxed text-[var(--ink-secondary)]">
          {text}
        </pre>
      ) : (
        <p className="text-[11px] text-[var(--ink-muted)]">
          {item.status === "running" || liveOutput?.running
            ? "Waiting for output..."
            : "No output."}
        </p>
      )}
      {isTruncated ? (
        <p className="text-[10px] text-[var(--ink-muted)]">Output truncated to live tail.</p>
      ) : null}
    </div>
  );
}

function DynamicToolExpanded({
  threadId,
  item,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2DynamicToolTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates omitted tool output on demand when expanded
  useEffect(() => {
    if (!item.outputOmitted) return;
    void getTurnItem(threadId, item.id).catch(() => undefined);
  }, [getTurnItem, item.id, item.outputOmitted, threadId]);

  const formattedInput = formatJsonPreview(item.input);
  const formattedOutput = formatJsonPreview(item.output);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      {item.viewedImagePath ? (
        <ViewedImagePreview
          threadId={threadId}
          path={item.viewedImagePath}
          onOpenImage={onOpenImage}
        />
      ) : null}
      {formattedInput ? (
        <div>
          <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
            Input
          </p>
          <pre className="max-h-48 overflow-auto rounded-md bg-[var(--surface-canvas)] p-2 font-mono text-[11px] text-[var(--ink-secondary)]">
            {formattedInput}
          </pre>
        </div>
      ) : null}
      {formattedOutput ? (
        <div>
          <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
            Output
          </p>
          <pre className="max-h-56 overflow-auto rounded-md bg-[var(--surface-canvas)] p-2 font-mono text-[11px] text-[var(--ink-secondary)]">
            {formattedOutput}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function SubagentExpanded({
  threadId,
  item,
  projectRoot,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2SubagentTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates omitted subagent prompt/result on demand when expanded
  useEffect(() => {
    if (!item.promptOmitted && !item.resultOmitted) return;
    void getTurnItem(threadId, item.id).catch(() => undefined);
  }, [getTurnItem, item.id, item.promptOmitted, item.resultOmitted, threadId]);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      {item.progress ? (
        <p className="font-mono text-[11px] text-[var(--ink-secondary)]">{item.progress}</p>
      ) : null}
      {item.prompt ? (
        <div>
          <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
            Brief
          </p>
          <div className="rounded-md bg-[var(--surface-canvas)] p-2 text-xs text-[var(--ink-secondary)]">
            <MarkdownContent
              markdown={item.prompt}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        </div>
      ) : null}
      {item.result ? (
        <div>
          <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
            Result
          </p>
          <div className="rounded-md bg-[var(--surface-canvas)] p-2 text-xs text-[var(--ink-primary)]">
            <MarkdownContent
              markdown={item.result}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FileChangeExpanded({
  item,
  projectRoot,
}: {
  readonly item: WireOrchestrationV2FileChangeTurnItem;
  readonly projectRoot?: string | null | undefined;
}) {
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);

  const openPath = (path: string) => {
    const editor = resolvePreferredEditor(availableEditors);
    void openInEditor({
      editor,
      cwd: path,
      ...(projectRoot ? { projectRoot } : {}),
    }).catch(() => undefined);
  };

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => openPath(item.fileName)}
          className="cursor-pointer font-mono text-[11px] text-[var(--ink-primary)] underline decoration-[var(--hairline-strong)] hover:decoration-[var(--ink-primary)]"
        >
          {item.fileName}
        </button>
        {item.changes?.map((change) => (
          <button
            key={`${change.operation}:${change.path}`}
            type="button"
            onClick={() => openPath(change.path)}
            className="cursor-pointer rounded-sm bg-[var(--surface-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            {change.operation} {change.path}
          </button>
        ))}
      </div>
      {item.diffStr ? (
        <pre className="max-h-64 overflow-auto rounded-md bg-[var(--surface-canvas)] p-2 font-mono text-[11px] leading-relaxed text-[var(--ink-secondary)]">
          {item.diffStr}
        </pre>
      ) : null}
    </div>
  );
}

function FileSearchExpanded({
  item,
  projectRoot,
}: {
  readonly item: WireOrchestrationV2FileSearchTurnItem;
  readonly projectRoot?: string | null | undefined;
}) {
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-1 font-mono text-[11px]`}>
      {(item.results ?? []).slice(0, 40).map((result) => (
        <button
          key={`${result.fileName}:${result.line ?? 0}:${result.column ?? 0}:${result.preview ?? ""}`}
          type="button"
          onClick={() => {
            const editor = resolvePreferredEditor(availableEditors);
            void openInEditor({
              editor,
              cwd: result.fileName,
              ...(result.line !== undefined
                ? {
                    position: {
                      line: result.line,
                      ...(result.column === undefined ? {} : { column: result.column }),
                    },
                  }
                : {}),
              ...(projectRoot ? { projectRoot } : {}),
            }).catch(() => undefined);
          }}
          className="flex w-full cursor-pointer items-baseline gap-2 rounded-sm px-1.5 py-0.5 text-left hover:bg-[var(--surface-hover)]"
        >
          <span className="shrink-0 text-[var(--ink-primary)]">
            {result.fileName}
            {result.line !== undefined ? `:${result.line}` : ""}
          </span>
          {result.preview ? (
            <span className="truncate text-[var(--ink-muted)]">{result.preview}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

function WebSearchExpanded({ item }: { readonly item: WireOrchestrationV2WebSearchTurnItem }) {
  const openExternal = useCockpitStore((state) => state.openExternal);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-1.5 text-xs`}>
      {(item.results ?? []).map((result) => (
        <div
          key={`${result.url ?? ""}:${result.title ?? ""}`}
          className="rounded-md bg-[var(--surface-canvas)] p-2"
        >
          {result.url ? (
            <button
              type="button"
              onClick={() => void openExternal(result.url!).catch(() => undefined)}
              className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--ink-primary)] hover:underline"
            >
              <span>{result.title || result.url}</span>
              <ExternalLink className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
            </button>
          ) : (
            <p className="font-medium text-[var(--ink-primary)]">{result.title}</p>
          )}
          {result.snippet ? (
            <p className="mt-0.5 text-[11px] text-[var(--ink-secondary)]">{result.snippet}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function ErrorRow({ item }: { readonly item: WireOrchestrationV2ErrorTurnItem }) {
  const openExternal = useCockpitStore((state) => state.openExternal);
  return (
    <div className="rounded-lg border border-[var(--status-failed)]/35 bg-[var(--surface-panel)] px-3 py-2 text-xs">
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--status-failed)]">
              {item.title || item.failure.class}
            </span>
            {item.failure.code ? (
              <span className="rounded-sm bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-failed)]">
                {item.failure.code}
              </span>
            ) : null}
            {item.retry ? (
              <span className="tabular-nums font-mono text-[10px] text-[var(--ink-muted)]">
                retry {item.retry.attempt}
                {item.retry.maxAttempts !== null ? `/${item.retry.maxAttempts}` : ""}
              </span>
            ) : null}
          </div>
          <p className="break-words text-[var(--ink-primary)]">{item.failure.message}</p>
          {item.failure.verificationUrl ? (
            <button
              type="button"
              onClick={() =>
                void openExternal(item.failure.verificationUrl!).catch(() => undefined)
              }
              className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)]"
            >
              Verify account
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TrailingChevron({ expanded }: { readonly expanded: boolean }) {
  return expanded ? (
    <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
  ) : (
    <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
  );
}

export const CommandRow = memo(function CommandRow({
  threadId,
  sourceThreadId,
  item,
  projectRoot,
  labelOverride,
  subtle = false,
  showRawToolName = false,
  onOpenImage,
  onForwardedShortcut,
}: CommandRowProps) {
  const selectThread = useCockpitStore((state) => state.selectThread);
  const [expanded, setExpanded] = useState(false);

  const itemSourceThreadId =
    (item as { readonly sourceThreadId?: string | null }).sourceThreadId ?? null;
  const owningThreadId = sourceThreadId || itemSourceThreadId || item.threadId || threadId;

  if (item.type === "error") {
    return <ErrorRow item={item} />;
  }

  if (item.type === "proposed_plan") {
    return (
      <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
        <div className="mb-2 flex items-center justify-between border-b border-[var(--hairline-subtle)] pb-1.5 text-xs">
          <span className="font-semibold text-[var(--ink-primary)]">
            {item.title || "Proposed Plan"}
          </span>
          {item.status === "failed" ? (
            <span className={FAILED_BADGE_CLASS}>{item.status}</span>
          ) : (
            <span className="text-[11px] text-[var(--ink-muted)]">{item.status}</span>
          )}
        </div>
        <MarkdownContent
          markdown={item.markdown}
          projectRoot={projectRoot}
          onOpenImage={onOpenImage}
        />
      </div>
    );
  }

  if (item.type === "dynamic_tool") {
    const htmlMeta = extractHtmlRenderMeta(item.output);
    const sentMessage = extractSentMessage(item.output);
    const summaryLabel = resolveDynamicToolDisplayLabel(item, {
      labelOverride,
      showRawToolName,
    });
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";

    return (
      <div className="space-y-1">
        {htmlMeta ? (
          <Suspense fallback={null}>
            <HtmlRenderFrame
              meta={htmlMeta}
              onOpenImage={onOpenImage}
              onForwardedShortcut={onForwardedShortcut}
            />
          </Suspense>
        ) : null}

        {sentMessage ? (
          <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2.5">
            <MarkdownContent
              markdown={sentMessage}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        ) : null}

        <div>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className={workLogTriggerClass({ failed, running, expanded, subtle })}
          >
            {running ? (
              <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
            ) : failed ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
            ) : (
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}
            <span className="min-w-0 flex-1 truncate">{summaryLabel}</span>
            {item.viewedImagePath ? (
              <span className="shrink-0 text-[11px] text-[var(--ink-muted)]">image</span>
            ) : null}
            {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
            <TrailingChevron expanded={expanded} />
          </button>
          {expanded ? (
            <DynamicToolExpanded threadId={owningThreadId} item={item} onOpenImage={onOpenImage} />
          ) : null}
        </div>
      </div>
    );
  }

  if (item.type === "subagent") {
    const provider = item.driver || item.providerInstanceId;
    const meta = resolveProviderVisualMeta(provider);
    const label = item.title || item.prompt.split("\n")[0] || "Subagent";
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";
    return (
      <div>
        <div className="flex min-h-6 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[13px] hover:bg-[var(--surface-hover)]">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="inline-flex shrink-0 items-center" aria-label={meta.label}>
              <ProviderIcon provider={provider} size={13} colored />
            </span>
            <span
              className={`min-w-0 flex-1 truncate ${
                failed
                  ? "text-[var(--status-failed)]"
                  : running
                    ? "text-[var(--status-working)]"
                    : "text-[var(--ink-secondary)]"
              }`}
            >
              {label}
            </span>
            {failed ? (
              <span className={FAILED_BADGE_CLASS}>{item.status}</span>
            ) : running ? (
              <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
            ) : null}
            <TrailingChevron expanded={expanded} />
          </button>
          {item.childThreadId ? (
            <button
              type="button"
              onClick={() => selectThread(item.childThreadId)}
              aria-label="Open subagent thread"
              className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              Open
            </button>
          ) : null}
        </div>
        {expanded ? (
          <SubagentExpanded
            threadId={owningThreadId}
            item={item}
            projectRoot={projectRoot}
            onOpenImage={onOpenImage}
          />
        ) : null}
      </div>
    );
  }

  if (item.type === "command_execution") {
    const failed =
      item.status === "failed" ||
      item.outputIndicatesFailure ||
      (item.exitCode !== undefined && item.exitCode !== 0);
    const running = !failed && (item.status === "running" || item.status === "pending");
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">{item.title || item.input}</span>
          {failed ? (
            <span className={`tabular-nums ${FAILED_BADGE_CLASS}`}>
              {item.exitCode !== undefined && item.exitCode !== 0
                ? `exit ${item.exitCode}`
                : "failed"}
            </span>
          ) : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <CommandExecutionExpanded threadId={owningThreadId} item={item} /> : null}
      </div>
    );
  }

  if (item.type === "reasoning") {
    const preview = item.text.replace(/\s+/gu, " ").trim().slice(0, 96);
    const running =
      Boolean(item.streaming) || item.status === "running" || item.status === "pending";
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ running, expanded, subtle: true })}
        >
          {running ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : (
            <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.streaming ? "Thinking..." : preview || "Reasoning"}
          </span>
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <div className={`${EXPANDED_PANEL_CLASS} text-xs text-[var(--ink-secondary)]`}>
            <MarkdownContent
              markdown={item.text}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        ) : null}
      </div>
    );
  }

  if (item.type === "file_change") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">{item.title || item.fileName}</span>
          {item.additions !== undefined || item.deletions !== undefined ? (
            <span className="tabular-nums shrink-0 font-mono text-[11px]">
              <span className="text-[var(--status-success)]">+{item.additions ?? 0}</span>{" "}
              <span className="text-[var(--status-failed)]">-{item.deletions ?? 0}</span>
            </span>
          ) : null}
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <FileChangeExpanded item={item} projectRoot={projectRoot} /> : null}
      </div>
    );
  }

  if (item.type === "file_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.title || item.pattern || "File search"}
          </span>
          {item.results ? (
            <span className="tabular-nums shrink-0 text-xs text-[var(--ink-muted)]">
              {item.results.length} matches
            </span>
          ) : null}
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <FileSearchExpanded item={item} projectRoot={projectRoot} /> : null}
      </div>
    );
  }

  if (item.type === "web_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.title || item.patterns?.join(", ") || "Web search"}
          </span>
          {item.results ? (
            <span className="tabular-nums shrink-0 text-xs text-[var(--ink-muted)]">
              {item.results.length} results
            </span>
          ) : null}
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <WebSearchExpanded item={item} /> : null}
      </div>
    );
  }

  if (item.type === "todo_list") {
    const doneCount = item.steps.filter((step) => step.status === "completed").length;
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ expanded, subtle })}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />
          <span className="min-w-0 flex-1 truncate">
            {item.explanation || item.title || "Checklist update"}
          </span>
          <span className="tabular-nums shrink-0 font-mono text-[11px] text-[var(--ink-muted)]">
            {doneCount}/{item.steps.length}
          </span>
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <ul className={`${EXPANDED_PANEL_CLASS} space-y-1 text-xs`}>
            {item.steps.map((step) => (
              <li key={step.id} className="flex items-center gap-2 text-[var(--ink-secondary)]">
                <span className="font-mono text-[10px] text-[var(--ink-muted)]">
                  {step.status === "completed" ? "[x]" : step.status === "running" ? "[>]" : "[ ]"}
                </span>
                <span
                  className={
                    step.status === "completed"
                      ? "text-[var(--ink-muted)] line-through"
                      : "text-[var(--ink-primary)]"
                  }
                >
                  {step.text}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  let compactText = item.title || item.type;
  if (item.type === "system_notice") compactText = item.message;
  else if (item.type === "notification") compactText = item.summary;
  else if (item.type === "compaction") compactText = item.summary || "Context compacted";
  else if (item.type === "handoff") compactText = `Context handoff (${item.strategy})`;
  else if (item.type === "fork") compactText = `Forked thread ${item.targetThreadId}`;
  else if (item.type === "thread_created") compactText = `Created thread ${item.targetThreadId}`;
  else if (item.type === "run_interrupt_request" || item.type === "run_interrupt_result") {
    compactText = item.message;
  } else if (item.type === "approval_request") {
    compactText = item.prompt || `Approval (${item.requestKind}): ${item.status}`;
  } else if (item.type === "user_input_request") {
    compactText = `Question (${item.questions.length}): ${item.status}`;
  } else if (item.type === "secret_request") {
    compactText = `Secret request (${item.label}): ${item.secretStatus}`;
  }

  const failed = item.status === "failed";
  const running = item.status === "running" || item.status === "pending";

  return (
    <div
      className={`flex min-h-6 items-center gap-2 rounded-md px-1.5 py-0.5 text-[13px] ${
        failed
          ? "text-[var(--status-failed)]"
          : running
            ? "text-[var(--status-working)]"
            : "text-[var(--ink-muted)]"
      }`}
    >
      {running ? (
        <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
      ) : failed ? (
        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
      ) : (
        <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
      )}
      <span className="min-w-0 flex-1 truncate">{compactText}</span>
      {failed ? <span className={FAILED_BADGE_CLASS}>{item.status}</span> : null}
    </div>
  );
});

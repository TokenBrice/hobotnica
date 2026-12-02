import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ErrorTurnItem,
  WireOrchestrationV2ProposedPlanTurnItem,
  WireOrchestrationV2TurnItem,
  WireVerifyGateResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Code2,
  Copy,
  ExternalLink,
  FileDiff,
  Globe,
  Info,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";

import {
  extractHtmlRenderMeta,
  extractSentMessage,
  formatCompactTokens,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatDurationMs } from "../state/elapsedTimer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { MessageAttachments } from "./MessageAttachments.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

const HtmlRenderFrame = retryableLazy(() =>
  import("./HtmlRenderFrame.tsx").then((mod) => ({ default: mod.HtmlRenderFrame })),
);

const LazyCommandRowExpanded = retryableLazy(() =>
  import("./CommandRowExpanded.tsx").then((mod) => ({ default: mod.CommandRowExpanded })),
);

function CommandRowExpanded(props: ComponentProps<typeof LazyCommandRowExpanded>) {
  return (
    <PanelErrorBoundary panelName="Tool details" inline={true}>
      <Suspense fallback={null}>
        <LazyCommandRowExpanded {...props} />
      </Suspense>
    </PanelErrorBoundary>
  );
}

export interface CommandRowProps {
  readonly threadId: string;
  readonly sourceThreadId?: string | null | undefined;
  readonly item: WireOrchestrationV2TurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly labelOverride?: string | undefined;
  readonly subtle?: boolean | undefined;
  readonly showRawToolName?: boolean | undefined;
  readonly deltaSummary?: string | undefined;
  readonly planDeltaLabel?: string | undefined;
  readonly onJumpToPlan?: (() => void) | undefined;
  readonly onInspectPlan?: (() => void) | undefined;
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
  hobotnica_verify_gate: [
    "Run verification gate",
    "Running verification gate",
    "Ran verification gate",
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
  preview_configure: ["Configure preview", "Configuring preview", "Configured preview"],
  preview_recording: ["Record preview", "Recording preview", "Updated preview recording"],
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

function relativizePath(rawPath: string, projectRoot?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !projectRoot) return trimmed;
  const normRoot = projectRoot.replace(/[\\/]+$/u, "");
  if (normRoot.length === 0) return trimmed;
  if (trimmed === normRoot) return ".";
  if (trimmed.startsWith(`${normRoot}/`) || trimmed.startsWith(`${normRoot}\\`)) {
    return trimmed.slice(normRoot.length + 1);
  }
  return trimmed;
}

function splitPathParts(displayPath: string): { readonly dir: string; readonly base: string } {
  const lastSep = Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\"));
  if (lastSep === -1) return { dir: "", base: displayPath };
  return {
    dir: displayPath.slice(0, lastSep + 1),
    base: displayPath.slice(lastSep + 1),
  };
}

function SplitFilePath({
  path,
  suffix,
  className,
}: {
  readonly path: string;
  readonly suffix?: string | undefined;
  readonly className?: string | undefined;
}) {
  const { dir, base } = splitPathParts(path);
  return (
    <span className={`inline-flex min-w-0 items-baseline font-mono text-xs ${className ?? ""}`}>
      {dir ? <span className="min-w-0 truncate text-[var(--ink-muted)]">{dir}</span> : null}
      <span className="shrink-0 text-[var(--ink-primary)]">
        {base}
        {suffix ?? ""}
      </span>
    </span>
  );
}

function computeItemDurationMs(item: {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}): number | null {
  if (!item.startedAt || !item.completedAt) return null;
  const start = Date.parse(item.startedAt);
  const end = Date.parse(item.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function ItemDurationMeta({
  item,
  running,
}: {
  readonly item: { readonly startedAt: string | null; readonly completedAt: string | null };
  readonly running: boolean;
}) {
  if (running) {
    const startMs = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
    if (!Number.isFinite(startMs) || startMs <= 0) return null;
    return (
      <ElapsedTimer
        startedAtMs={startMs}
        completedAtMs={null}
        format="compact"
        className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
      />
    );
  }
  const durationMs = computeItemDurationMs(item);
  if (durationMs === null || durationMs < 1_000) return null;
  return (
    <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
      {formatDurationMs(durationMs)}
    </span>
  );
}

function RunningDot() {
  return (
    <span
      aria-hidden="true"
      className="mx-[4px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-working)]"
    />
  );
}

function DiffStat({
  additions,
  deletions,
}: {
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}) {
  const add = additions ?? 0;
  const del = deletions ?? 0;
  if (add <= 0 && del <= 0) return null;
  return (
    <span className="tabular-nums shrink-0 font-mono text-2xs">
      {add > 0 ? <span className="text-[var(--status-success)]">+{add}</span> : null}
      {add > 0 && del > 0 ? " " : null}
      {del > 0 ? <span className="text-[var(--status-failed)]">−{del}</span> : null}
    </span>
  );
}

function useCopyState() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears pending copy confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copy = useCallback((text: string) => {
    void globalThis.navigator?.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1_500);
    });
  }, []);

  return { copied, copy };
}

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

function extractTargetArgDetail(input: unknown, projectRoot?: string | null): string | null {
  const record = parseInputRecord(input);
  if (record === null) return null;

  const pickString = (key: string): string | null => {
    const value = record[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim().replace(/\s+/gu, " ");
    return trimmed.length > 0 ? trimmed : null;
  };

  const rawPath = pickString("path") ?? pickString("Path") ?? pickString("file_path");
  if (rawPath !== null) {
    const rel = relativizePath(rawPath, projectRoot);
    return rel.length > 64 ? `…${rel.slice(-63)}` : rel;
  }
  const query = pickString("query");
  if (query !== null) {
    return query.length > 56 ? `${query.slice(0, 55)}…` : query;
  }
  const url = pickString("url");
  if (url !== null) {
    try {
      const parsed = new URL(url);
      const compact = `${parsed.hostname.replace(/^www\./u, "")}${parsed.pathname === "/" ? "" : parsed.pathname}`;
      return compact.length > 56 ? `${compact.slice(0, 55)}…` : compact;
    } catch {
      return url.length > 56 ? `${url.slice(0, 55)}…` : url;
    }
  }
  const title = pickString("title");
  if (title !== null) {
    return title.length > 56 ? `${title.slice(0, 55)}…` : title;
  }
  return null;
}

function resolveHobotnicaMcpToolLabel(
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
    readonly projectRoot?: string | null | undefined;
  },
): string {
  if (options?.labelOverride) return options.labelOverride;
  if (options?.showRawToolName) return item.title || item.toolName || "Tool";

  const trimmedTitle = item.title?.trim() ?? "";
  const trimmedToolName = item.toolName?.trim() ?? "";

  const appendDetail = (baseLabel: string): string => {
    const detail = extractTargetArgDetail(item.input, options?.projectRoot);
    if (detail === null) return baseLabel;
    if (baseLabel.toLowerCase().includes(detail.toLowerCase())) return baseLabel;
    return `${baseLabel} · ${detail}`;
  };

  if (trimmedTitle.length > 0 && parseHobotnicaMcpToolName(trimmedTitle) === null) {
    return appendDetail(trimmedTitle);
  }

  const resolvedMcp = resolveHobotnicaMcpToolLabel(
    trimmedToolName || trimmedTitle,
    item.input,
    item.status,
  );
  if (resolvedMcp !== null) {
    const targetDetail = extractTargetArgDetail(item.input, options?.projectRoot);
    if (targetDetail !== null && !resolvedMcp.toLowerCase().includes(targetDetail.toLowerCase())) {
      return `${resolvedMcp} · ${targetDetail}`;
    }
    if (options?.includeInputDetail) {
      const inputRecord = parseInputRecord(item.input);
      const detailRole = typeof inputRecord?.role === "string" ? inputRecord.role.trim() : "";
      if (detailRole.length > 0) return `${resolvedMcp} · ${detailRole}`;
    }
    return resolvedMcp;
  }

  return appendDetail(trimmedTitle || trimmedToolName || "Tool");
}

function workLogTriggerClass(options: {
  readonly failed?: boolean;
  readonly running?: boolean;
  readonly expanded?: boolean;
  readonly subtle?: boolean;
}): string {
  const tone = options.failed
    ? "text-[var(--ink-secondary)] hover:bg-[var(--status-failed-surface)]/45"
    : options.running
      ? "text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
      : options.expanded
        ? "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
        : options.subtle
          ? "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
          : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]";
  return `group/row flex min-h-[26px] w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-left text-ui ${tone}`;
}

const FAILED_BADGE_CLASS =
  "shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-failed)]";

function stripReasoningMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`#>]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function formatResetAtHint(resetAt: string | null | undefined): string | null {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return `resets ${resetAt}`;
  try {
    return `resets ${new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  } catch {
    return `resets ${resetAt}`;
  }
}

function ErrorRow({ item }: { readonly item: WireOrchestrationV2ErrorTurnItem }) {
  const { copied, copy } = useCopyState();
  const resetHint = formatResetAtHint(item.failure.resetAt);
  const retryDelayHint =
    item.retry?.retryDelayMs !== null &&
    item.retry?.retryDelayMs !== undefined &&
    item.retry.retryDelayMs > 0
      ? `retrying in ${formatDurationMs(item.retry.retryDelayMs)}`
      : null;

  const copyPayload = [
    item.title || item.failure.class,
    item.failure.code ? `[${item.failure.code}]` : "",
    item.failure.message,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--status-failed)]/30 border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/40 px-3 py-2 text-xs">
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--status-failed)]">
              {item.title || item.failure.class}
            </span>
            {item.failure.code ? (
              <span className="rounded-[var(--radius-chip)] bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-failed)]">
                {item.failure.code}
              </span>
            ) : null}
            {item.retry ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                retry {item.retry.attempt}
                {item.retry.maxAttempts !== null ? `/${item.retry.maxAttempts}` : ""}
              </span>
            ) : null}
            {retryDelayHint ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                · {retryDelayHint}
              </span>
            ) : null}
            {resetHint ? (
              <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                · {resetHint}
              </span>
            ) : null}
          </div>
          <p className="break-words text-[var(--ink-primary)]">{item.failure.message}</p>
          {item.failure.verificationUrl ? (
            <button
              type="button"
              onClick={() =>
                void useCockpitStore
                  .getState()
                  .openExternal(item.failure.verificationUrl!)
                  .catch(() => undefined)
              }
              className="inline-flex cursor-pointer items-center gap-1 text-2xs text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)]"
            >
              Verify account
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => copy(copyPayload)}
          aria-label="Copy error"
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[var(--status-success)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

function ProposedPlanCard({
  item,
  projectRoot,
  onOpenImage,
}: {
  readonly item: WireOrchestrationV2ProposedPlanTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const { copied, copy } = useCopyState();

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
      <div
        className={`flex items-center justify-between gap-2 text-xs ${
          collapsed ? "" : "mb-2 border-b border-[var(--hairline-subtle)] pb-1.5"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {item.streaming ? <RunningDot /> : null}
          <span className="truncate font-semibold text-[var(--ink-primary)]">
            {item.title || "Proposed Plan"}
          </span>
          {item.streaming ? (
            <span className="font-mono text-2xs text-[var(--status-working)]">Drafting</span>
          ) : item.status === "failed" ? (
            <span className={FAILED_BADGE_CLASS}>{item.status}</span>
          ) : (
            <span className="text-2xs text-[var(--ink-muted)]">{item.status}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => copy(item.markdown)}
            aria-label="Copy proposed plan"
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            {collapsed ? "Expand" : "Collapse"}
          </button>
        </div>
      </div>
      {!collapsed ? (
        <MarkdownContent
          markdown={item.markdown}
          streaming={item.streaming}
          projectRoot={projectRoot}
          onOpenImage={onOpenImage}
        />
      ) : null}
    </div>
  );
}

function SentMessageCard({
  markdown,
  projectRoot,
  inspectOpen,
  onToggleInspect,
  onOpenImage,
}: {
  readonly markdown: string;
  readonly projectRoot?: string | null | undefined;
  readonly inspectOpen: boolean;
  readonly onToggleInspect: () => void;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const { copied, copy } = useCopyState();
  return (
    <div className="group/sent relative rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3.5 py-2.5 shadow-[var(--edge-light)]">
      <div
        className={`absolute top-2 right-2 flex items-center gap-1 transition-opacity ${
          copied || inspectOpen
            ? "opacity-100"
            : "opacity-0 group-focus-within/sent:opacity-100 group-hover/sent:opacity-100 [@media(hover:none)]:opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={() => copy(markdown)}
          aria-label="Copy sent message"
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--surface-popover)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[var(--status-success)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          onClick={onToggleInspect}
          aria-pressed={inspectOpen}
          aria-label="Inspect tool call"
          className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
            inspectOpen
              ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
              : "bg-[var(--surface-popover)] text-[var(--ink-muted)]"
          }`}
        >
          <Code2 className="h-3 w-3" />
        </button>
      </div>
      <MarkdownContent markdown={markdown} projectRoot={projectRoot} onOpenImage={onOpenImage} />
    </div>
  );
}

const VERIFICATION_REASON_LABELS: Readonly<
  Record<NonNullable<WireVerifyGateResult["verificationReason"]>, string>
> = {
  command_failed: "Command failed",
  command_unavailable: "Command unavailable",
  timed_out: "Timed out",
  aborted: "Aborted",
  workspace_snapshot_unavailable: "Workspace snapshot unavailable",
  submodule_snapshot_unavailable: "Submodule snapshot unavailable",
  workspace_mutated_during_gate: "Workspace changed while the gate ran",
  isolated_export_unavailable: "Isolated checkout unavailable",
  isolated_export_mutated_during_gate: "Isolated checkout changed while the gate ran",
};

const VERIFY_BADGE_BASE =
  "shrink-0 rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium";

function VerifyGateCard({
  threadId,
  itemId,
  result,
}: {
  readonly threadId: string;
  readonly itemId: string;
  readonly result: WireVerifyGateResult;
}) {
  const [outputOpen, setOutputOpen] = useState(false);
  const { copied, copy } = useCopyState();
  const reason = result.verificationReason
    ? (VERIFICATION_REASON_LABELS[result.verificationReason] ?? result.verificationReason)
    : null;
  const submoduleCount = Object.keys(result.submoduleOids).length;
  const { treeOid } = result;
  const badge = result.verifiedGreen ? (
    <span
      data-verify-status="verified-green"
      className={`${VERIFY_BADGE_BASE} bg-[var(--status-success-surface)] text-[var(--status-success)]`}
    >
      Verified green
    </span>
  ) : result.passed ? (
    <span
      data-verify-status="passed-unverified"
      className={`${VERIFY_BADGE_BASE} bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]`}
    >
      Passed (unverified)
    </span>
  ) : (
    <span
      data-verify-status="failed"
      className={`${VERIFY_BADGE_BASE} bg-[var(--status-failed-surface)] text-[var(--status-failed)]`}
    >
      Failed
    </span>
  );

  return (
    <div
      data-verify-gate={result.gate}
      className="space-y-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {badge}
        <span className="font-medium text-[var(--ink-primary)]">{result.gate}</span>
        <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
          {formatDurationMs(result.durationMs)}
        </span>
        {!result.passed ? (
          <span className="tabular-nums font-mono text-2xs text-[var(--status-failed)]">
            exit {result.exitCode ?? "none"} · {result.consecutiveFailures}/
            {result.maxConsecutiveFailures} consecutive failures
          </span>
        ) : null}
      </div>
      {reason !== null && !result.verifiedGreen ? (
        <p className="text-2xs text-[var(--ink-secondary)]">{reason}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-2xs text-[var(--ink-muted)]">
        <span title={result.definitionHash}>def {result.definitionHash.slice(0, 12)}</span>
        {treeOid !== null ? <span title={treeOid}>tree {treeOid.slice(0, 12)}</span> : null}
        {submoduleCount > 0 ? (
          <span>
            {submoduleCount} {submoduleCount === 1 ? "submodule" : "submodules"}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-label="Copy receipt reference"
          onClick={() => copy(JSON.stringify({ threadId, itemId }))}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Copy className="h-3 w-3" aria-hidden="true" />
          {copied ? "Copied" : "Copy receipt reference"}
        </button>
        {result.tailOutput.length > 0 ? (
          <button
            type="button"
            aria-expanded={outputOpen}
            onClick={() => setOutputOpen((open) => !open)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {outputOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            Output
          </button>
        ) : null}
        {result.verifiedGreen && treeOid !== null ? (
          <button
            type="button"
            onClick={() =>
              useCockpitStore.getState().openVerifyGateDiff({
                threadId,
                gate: result.gate,
                treeOid,
                resultId: itemId,
                ...(result.commitOid === null ? {} : { baseCommitOid: result.commitOid }),
              })
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
          >
            <FileDiff className="h-3 w-3" aria-hidden="true" />
            Inspect diff since last green
          </button>
        ) : null}
      </div>
      {outputOpen ? (
        <pre className="max-h-48 overflow-auto rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-2 font-mono text-2xs whitespace-pre-wrap break-words text-[var(--ink-secondary)]">
          {result.tailOutput}
        </pre>
      ) : null}
    </div>
  );
}

function TrailingChevron({ expanded }: { readonly expanded: boolean }) {
  return expanded ? (
    <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-100" />
  ) : (
    <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)] opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" />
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
  deltaSummary,
  planDeltaLabel,
  onJumpToPlan,
  onInspectPlan,
  onOpenImage,
  onForwardedShortcut,
}: CommandRowProps) {
  const targetThreadIdForLookup =
    item.type === "fork" || item.type === "thread_created" ? item.targetThreadId : null;
  const resolvedTargetThreadTitle = useCockpitStore((state) =>
    targetThreadIdForLookup
      ? (state.shell.threadsById[targetThreadIdForLookup]?.title ?? null)
      : null,
  );
  const [expanded, setExpanded] = useState(false);

  const itemSourceThreadId =
    (item as { readonly sourceThreadId?: string | null }).sourceThreadId ?? null;
  const owningThreadId = sourceThreadId || itemSourceThreadId || item.threadId || threadId;

  if (item.type === "error") {
    return <ErrorRow item={item} />;
  }

  if (item.type === "proposed_plan") {
    return <ProposedPlanCard item={item} projectRoot={projectRoot} onOpenImage={onOpenImage} />;
  }

  if (item.type === "compaction") {
    return (
      <div className="flex items-center gap-3 py-1.5 text-2xs text-[var(--ink-muted)]">
        <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono">
          <span>{item.summary || "Context compacted"}</span>
          {item.beforeTokenCount !== undefined && item.afterTokenCount !== undefined ? (
            <span className="tabular-nums text-[var(--ink-secondary)]">
              {formatCompactTokens(item.beforeTokenCount)} →{" "}
              {formatCompactTokens(item.afterTokenCount)}
            </span>
          ) : null}
        </span>
        <div className="h-px flex-1 bg-[var(--hairline-subtle)]" />
      </div>
    );
  }

  if (item.type === "fork" || item.type === "thread_created") {
    const prefix = item.type === "fork" ? "Forked thread" : "Created thread";
    const displayTitle = resolvedTargetThreadTitle || item.targetThreadId;
    return (
      <div className="flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui text-[var(--ink-muted)]">
        <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="shrink-0">{prefix}</span>
        <button
          type="button"
          onClick={() => useCockpitStore.getState().selectThread(item.targetThreadId)}
          className="min-w-0 truncate cursor-pointer text-[var(--ink-secondary)] underline decoration-[var(--hairline-strong)] hover:text-[var(--ink-primary)] hover:decoration-[var(--ink-primary)]"
        >
          {displayTitle}
        </button>
      </div>
    );
  }

  if (item.type === "system_notice") {
    const isErr = item.level === "error";
    const isWarn = item.level === "warning";
    return (
      <div
        className={`flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-2 py-1 text-xs ${
          isErr
            ? "border border-[var(--status-failed)]/30 bg-[var(--status-failed-surface)]/40 text-[var(--status-failed)]"
            : isWarn
              ? "border border-[var(--status-needs-you)]/30 bg-[var(--status-needs-you-surface)]/40 text-[var(--status-needs-you)]"
              : "text-[var(--ink-muted)]"
        }`}
      >
        {isErr ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        ) : isWarn ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        )}
        <span className="min-w-0 flex-1 break-words">{item.message}</span>
      </div>
    );
  }

  if (item.type === "dynamic_tool") {
    const htmlMeta = extractHtmlRenderMeta(item.output);
    const sentMessage = extractSentMessage(item.output);
    const summaryLabel = resolveDynamicToolDisplayLabel(item, {
      labelOverride,
      showRawToolName,
      projectRoot,
    });
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";
    const hideRedundantBar =
      !showRawToolName &&
      item.status === "completed" &&
      (htmlMeta !== null || sentMessage !== null);

    return (
      <div className="space-y-1">
        {htmlMeta ? (
          <PanelErrorBoundary panelName="HTML preview" inline={true}>
            <Suspense fallback={null}>
              <HtmlRenderFrame
                meta={htmlMeta}
                producingThreadId={owningThreadId}
                onOpenImage={onOpenImage}
                onForwardedShortcut={onForwardedShortcut}
                onInspectToolCall={
                  hideRedundantBar ? () => setExpanded((prev) => !prev) : undefined
                }
                inspectToolCallOpen={hideRedundantBar ? expanded : undefined}
              />
            </Suspense>
          </PanelErrorBoundary>
        ) : null}

        {item.verifyGate ? (
          <VerifyGateCard threadId={owningThreadId} itemId={item.id} result={item.verifyGate} />
        ) : null}

        {sentMessage ? (
          <SentMessageCard
            markdown={sentMessage}
            projectRoot={projectRoot}
            inspectOpen={expanded}
            onToggleInspect={() => setExpanded((prev) => !prev)}
            onOpenImage={onOpenImage}
          />
        ) : null}

        {!hideRedundantBar ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className={workLogTriggerClass({ failed, running, expanded, subtle })}
          >
            {running ? (
              <RunningDot />
            ) : failed ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
            ) : (
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}
            <span className="min-w-0 flex-1 truncate">{summaryLabel}</span>
            {item.viewedImagePath ? (
              <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">image</span>
            ) : null}
            <ItemDurationMeta item={item} running={running} />
            {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
            <TrailingChevron expanded={expanded} />
          </button>
        ) : null}

        {expanded ? (
          <CommandRowExpanded
            kind="dynamic_tool"
            threadId={owningThreadId}
            item={item}
            onOpenImage={onOpenImage}
          />
        ) : null}
      </div>
    );
  }

  if (item.type === "subagent") {
    const provider = item.driver || item.providerInstanceId;
    const meta = resolveProviderVisualMeta(provider);
    const label = item.title || item.prompt.split("\n")[0] || "Subagent";
    const running = item.status === "running" || item.status === "pending";
    const failed = item.status === "failed";
    const handleOpenInspector = () => {
      useCockpitStore.getState().inspectSubagent({
        key: item.childThreadId ?? item.subagentId,
        owningThreadId,
        subagentId: item.subagentId,
        childThreadId: item.childThreadId,
        origin: item.origin,
      });
    };
    return (
      <div>
        <div className="group/row flex min-h-[26px] items-center gap-1.5 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui hover:bg-[var(--surface-hover)]">
          <button
            type="button"
            onClick={handleOpenInspector}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="inline-flex shrink-0 items-center" aria-label={meta.label}>
              <ProviderIcon provider={provider} size={13} colored />
            </span>
            <span
              className={`min-w-0 flex-1 truncate ${
                running ? "text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
              }`}
            >
              {label}
            </span>
            <ItemDurationMeta item={item} running={running} />
            {failed ? (
              <span className={FAILED_BADGE_CLASS}>{item.status}</span>
            ) : running ? (
              <RunningDot />
            ) : null}
          </button>
          {item.childThreadId ? (
            <button
              type="button"
              onClick={() => useCockpitStore.getState().selectThread(item.childThreadId)}
              aria-label="Open subagent thread"
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
            >
              Open thread
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse subagent details" : "Expand subagent details"}
            className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-active)]"
          >
            <TrailingChevron expanded={expanded} />
          </button>
        </div>
        {expanded ? (
          <CommandRowExpanded
            kind="subagent"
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
    const isStopped = item.status === "cancelled" || item.status === "interrupted";
    const failed =
      !isStopped &&
      (item.status === "failed" ||
        item.outputIndicatesFailure ||
        (item.exitCode !== undefined && item.exitCode !== 0));
    const running =
      !failed && !isStopped && (item.status === "running" || item.status === "pending");
    const trimmedTitle = item.title?.trim() ?? "";
    const trimmedInput = item.input.trim();
    const hasDistinctTitle = trimmedTitle.length > 0 && trimmedTitle !== trimmedInput;

    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
            {hasDistinctTitle ? (
              <>
                <span className="shrink-0 truncate">{trimmedTitle}</span>
                {trimmedInput ? (
                  <span className="min-w-0 truncate font-mono text-xs text-[var(--ink-muted)]">
                    {trimmedInput}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                {trimmedInput || trimmedTitle || "Command"}
              </span>
            )}
          </span>
          <ItemDurationMeta item={item} running={running} />
          {isStopped ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
              stopped
            </span>
          ) : failed ? (
            <span className={`tabular-nums ${FAILED_BADGE_CLASS}`}>
              {item.exitCode !== undefined && item.exitCode !== 0
                ? `exit ${item.exitCode}`
                : "failed"}
            </span>
          ) : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="command_execution" threadId={owningThreadId} item={item} />
        ) : null}
      </div>
    );
  }

  if (item.type === "reasoning") {
    const stripped = stripReasoningMarkdown(item.text);
    const running =
      Boolean(item.streaming) || item.status === "running" || item.status === "pending";
    const durationMs = computeItemDurationMs(item);
    const tailSnippet = stripped.length > 80 ? `…${stripped.slice(-80).trimStart()}` : stripped;
    const headPreview = stripped.slice(0, 96);

    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ running, expanded, subtle: true })}
        >
          {running ? (
            <RunningDot />
          ) : (
            <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          {running ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
              <span className="shrink-0 text-[var(--ink-primary)]">Thinking</span>
              <ItemDurationMeta item={item} running={true} />
              {tailSnippet ? (
                <span className="min-w-0 truncate text-xs text-[var(--ink-muted)]">
                  {tailSnippet}
                </span>
              ) : null}
            </span>
          ) : durationMs !== null && durationMs >= 1_000 ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
              <span className="shrink-0 text-[var(--ink-secondary)]">
                Thought for {formatDurationMs(durationMs)}
              </span>
              {headPreview ? (
                <span className="min-w-0 truncate text-[var(--ink-muted)]">{headPreview}</span>
              ) : null}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate">{headPreview || "Reasoning"}</span>
          )}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <div className="mt-1 ml-[7px] max-h-80 overflow-x-hidden overflow-y-auto border-l border-[var(--hairline-strong)] pl-4 text-xs text-[var(--ink-secondary)]">
            <MarkdownContent
              markdown={item.text}
              streaming={running}
              compact={true}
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
    const relPath = relativizePath(item.fileName, projectRoot);
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
            {item.fileName ? (
              <SplitFilePath path={relPath} />
            ) : (
              <span className="truncate">{item.title || "File change"}</span>
            )}
          </span>
          <DiffStat additions={item.additions} deletions={item.deletions} />
          <ItemDurationMeta item={item} running={running} />
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="file_change" item={item} projectRoot={projectRoot} />
        ) : null}
      </div>
    );
  }

  if (item.type === "file_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    const matchCount = item.results?.length;
    const rawPattern = item.pattern ? relativizePath(item.pattern, projectRoot) : null;
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.title ? (
              item.title
            ) : rawPattern ? (
              <span className="font-mono text-xs">{rawPattern}</span>
            ) : (
              "File search"
            )}
          </span>
          {matchCount !== undefined ? (
            <span className="tabular-nums shrink-0 text-2xs text-[var(--ink-muted)]">
              {matchCount} {matchCount === 1 ? "match" : "matches"}
            </span>
          ) : null}
          <ItemDurationMeta item={item} running={running} />
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="file_search" item={item} projectRoot={projectRoot} />
        ) : null}
      </div>
    );
  }

  if (item.type === "web_search") {
    const failed = item.status === "failed";
    const running = item.status === "running" || item.status === "pending";
    const resultCount = item.results?.length;
    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({ failed, running, expanded, subtle })}
        >
          {running ? (
            <RunningDot />
          ) : failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : (
            <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {item.title || item.patterns?.join(", ") || "Web search"}
          </span>
          {resultCount !== undefined ? (
            <span className="tabular-nums shrink-0 text-2xs text-[var(--ink-muted)]">
              {resultCount} {resultCount === 1 ? "result" : "results"}
            </span>
          ) : null}
          <ItemDurationMeta item={item} running={running} />
          {failed ? <span className={FAILED_BADGE_CLASS}>failed</span> : null}
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? <CommandRowExpanded kind="web_search" item={item} /> : null}
      </div>
    );
  }

  if (item.type === "todo_list") {
    const doneCount = item.steps.filter((step) => step.status === "completed").length;
    const skippedCount = item.steps.filter((step) => step.status === "skipped").length;
    const hasFailed = item.steps.some((step) => step.status === "failed");
    const hasRunning = item.steps.some((step) => step.status === "running");
    const allDone =
      item.steps.length > 0 && doneCount + skippedCount === item.steps.length && !hasFailed;
    const displayLabel =
      planDeltaLabel || deltaSummary || item.explanation || item.title || "Checklist update";
    const jumpHandler = onJumpToPlan ?? onInspectPlan;

    return (
      <div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={workLogTriggerClass({
            failed: hasFailed,
            running: hasRunning,
            expanded,
            subtle,
          })}
        >
          {hasFailed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
          ) : allDone ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />
          ) : hasRunning ? (
            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          ) : (
            <span
              aria-hidden="true"
              className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-[var(--ink-muted)]"
            />
          )}
          <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
          <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
            {doneCount}/{item.steps.length}
          </span>
          <TrailingChevron expanded={expanded} />
        </button>
        {expanded ? (
          <CommandRowExpanded kind="todo_list" item={item} onJumpToPlan={jumpHandler} />
        ) : null}
      </div>
    );
  }

  const questionAttachments =
    item.type === "user_input_request" && item.questionAnswer !== undefined
      ? Object.values(item.questionAnswer.attachmentsByQuestionId).flat()
      : [];
  let compactText = item.title || item.type;
  if (item.type === "notification") compactText = item.summary;
  else if (item.type === "handoff") compactText = `Context handoff (${item.strategy})`;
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
    <>
      <div
        className={`flex min-h-[26px] items-center gap-2 rounded-[var(--radius-control)] px-1.5 py-0.5 text-ui ${
          failed
            ? "text-[var(--ink-secondary)]"
            : running
              ? "text-[var(--ink-primary)]"
              : "text-[var(--ink-muted)]"
        }`}
      >
        {running ? (
          <RunningDot />
        ) : failed ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />
        ) : (
          <Info className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        )}
        <span className="min-w-0 flex-1 truncate">{compactText}</span>
        <ItemDurationMeta item={item} running={running} />
        {failed ? <span className={FAILED_BADGE_CLASS}>{item.status}</span> : null}
      </div>
      {questionAttachments.length > 0 ? (
        <MessageAttachments
          attachments={questionAttachments}
          onOpenImage={onOpenImage}
          downloadFiles
        />
      ) : null}
    </>
  );
});

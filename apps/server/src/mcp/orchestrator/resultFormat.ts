import { conversationToolContent } from "@hobotnica/shared/toolOutput";
import {
  idleCompactionOf,
  type DelegatedStructuredResult,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpCompactTaskResult,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpStructuredResultHandle,
  type OrchestratorMcpTaskBatchStatusResult,
  type OrchestratorMcpWaveStatusResult,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadPage,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadTimelineItem,
  type ProjectId,
  type ThreadId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  isTerminalDelegatedTaskStatus,
  latestProviderTurnForAttempt,
  liveQuestionRequestIds,
  orchestratorMcpThreadReadOnly,
} from "@hobotnica/contracts";
import { backgroundWorkHoldsCompletion } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { threadPullRequestUpdatedAtMs } from "@hobotnica/shared/threadPullRequests";
import {
  threadPullRequestIdentityOf,
  visibleThreadPullRequests,
} from "../../sourceControl/threadPullRequests.ts";
import * as DateTime from "effect/DateTime";
import type { ThreadFindExcerpt } from "../../orchestration-v2/ThreadFind.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { type McpInvocationScope, threadLinkFor } from "../McpInvocationContext.ts";
import { cutText } from "../previewSnapshotBounds.ts";
import { truncateUtf8Head } from "../../orchestration-v2/storageCaps.ts";
import { verdictHandle } from "../../orchestration-v2/runOutput.ts";
import { THREAD_READ_RESULT_MAX_BYTES } from "./access.ts";

export const DEFAULT_THREAD_LIST_LIMIT = 10;
export const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 10;
export const DEFAULT_THREAD_ITEM_MAX_CHARS = 2_500;
/** The most `maxCharsPerItem` allows, and what a read of one item gets without it. */
export const MAX_THREAD_ITEM_CHARS = 20_000;
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Providers report whole shell commands here; uncut, one row can outgrow a list page.
const BACKGROUND_TASK_DESCRIPTION_MAX_CHARS = 500;

export function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

// Provider-internal links (parentTaskId, providerInstanceId) stay out of agent results.
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
): Required<Pick<OrchestratorMcpThreadListItem, "blockedOnThreadWait" | "pendingBackgroundTasks">> {
  return {
    blockedOnThreadWait: thread.blockedOnThreadWait === true,
    pendingBackgroundTasks: (thread.pendingBackgroundTasks ?? []).map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      ...(task.description === undefined
        ? {}
        : { description: cutText(task.description, BACKGROUND_TASK_DESCRIPTION_MAX_CHARS) }),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        ...threadPullRequestIdentityOf(link),
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(
  activeStatus: OrchestratorMcpThreadListItem["status"] | null | undefined,
  settledStatus: OrchestratorMcpThreadListItem["status"],
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
) {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

export const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> =
  new Set(["queued", "preparing", "starting", "running", "waiting"]);

export function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

const threadRole = ({
  chiefOfStaffScope,
  launchedByThreadId,
}: Pick<OrchestrationV2ThreadShell, "chiefOfStaffScope" | "launchedByThreadId">) => ({
  ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
  ...(launchedByThreadId === undefined ? {} : { launchedByThreadId }),
});

export function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  counts: Pick<OrchestratorMcpThreadListItem, "activeWatchCount" | "activeLaunchedCount"> = {},
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: threadLinkFor(scope, shell.id, shell.title),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: listedThreadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadBackgroundWork(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(shell),
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    ...threadRole(shell),
    ...withoutUnset(counts),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

const withoutUnset = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => Boolean(value) && !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;

const unlessDefaultMode = (mode: OrchestrationV2ThreadShell["interactionMode"]) =>
  mode === "default" ? undefined : mode;

/** A listed thread for the caller. Only a thread's agent gets the short row. */
export function threadListRowFor(
  scope: Pick<McpInvocationScope, "thread">,
  listedProjectId: ProjectId | null,
  item: OrchestratorMcpThreadListItem,
): OrchestratorMcpThreadListRow {
  if (scope.thread === undefined) return item;
  const {
    projectId,
    latestRunId,
    interactionMode,
    linkedPullRequest,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    settled,
    settledAt,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    parentThreadId,
    relationshipToParent,
    ...row
  } = item;
  return {
    ...row,
    ...withoutUnset({
      projectId: projectId === listedProjectId ? undefined : projectId,
      latestRunId,
      interactionMode: unlessDefaultMode(interactionMode),
      linkedPullRequest,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      settled,
      settledAt,
      blockedOnThreadWait,
      pendingBackgroundTasks,
      parentThreadId,
      relationshipToParent,
    }),
  };
}

function agentThreadDetail(
  detail: OrchestratorMcpThreadDetail,
): NonNullable<OrchestratorMcpThreadReadPage["thread"]> {
  const {
    latestRunId,
    activeRunId,
    interactionMode,
    linkedPullRequest,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    titleRegeneration,
    lastTitleRegeneration,
    branch,
    worktreePath,
    parentThreadId,
    relationshipToParent,
    pendingRequestCount,
    archived,
    settled,
    settledAt,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    ...thread
  } = detail;
  return {
    ...thread,
    ...withoutUnset({
      latestRunId,
      activeRunId,
      interactionMode: unlessDefaultMode(interactionMode),
      linkedPullRequest,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      titleRegeneration,
      lastTitleRegeneration,
      branch,
      worktreePath,
      parentThreadId,
      relationshipToParent,
      pendingRequestCount,
      archived,
      settled,
      settledAt,
      blockedOnThreadWait,
      pendingBackgroundTasks,
    }),
  };
}

function agentThreadRun({
  executedModel,
  startedAt,
  completedAt,
  ...run
}: OrchestratorMcpThreadRun): NonNullable<OrchestratorMcpThreadReadPage["recentRuns"]>[number] {
  return { ...run, ...withoutUnset({ executedModel, startedAt, completedAt }) };
}

function agentReadItem(
  threadId: ThreadId,
  {
    visibility,
    sourceThreadId,
    runId,
    messageId,
    createdBy,
    creationSource,
    status,
    title,
    text,
    textTruncated,
    nextTextOffset,
    ...item
  }: OrchestratorMcpThreadTimelineItem,
): OrchestratorMcpThreadReadPage["items"][number] {
  return {
    ...item,
    ...withoutUnset({
      visibility: visibility === "local" ? undefined : visibility,
      sourceThreadId: sourceThreadId === threadId ? undefined : sourceThreadId,
      runId,
      messageId,
      createdBy,
      creationSource,
      status: status === "completed" ? undefined : status,
      title,
    }),
    ...(text === null ? {} : { text }),
    ...withoutUnset({ textTruncated, nextTextOffset }),
  };
}

type ThreadReadPosition = Pick<
  OrchestratorMcpThreadReadInput,
  "itemId" | "afterPosition" | "beforePosition"
>;

/** Whether the read shows the thread's newest items, as a first read does. */
export const isNewestThreadPage = (input: ThreadReadPosition, totalItems: number) =>
  input.afterPosition === undefined &&
  input.itemId === undefined &&
  (input.beforePosition === undefined || input.beforePosition >= totalItems);

/** An agent gets the newest run once, on the newest page. */
export const threadRunLimitFor = (
  scope: Pick<McpInvocationScope, "thread">,
  requested: number | undefined,
  newestPage: boolean,
) => requested ?? (scope.thread === undefined ? DEFAULT_THREAD_RUN_LIMIT : newestPage ? 1 : 0);

/**
 * A thread read for the caller. Only a thread's agent gets the short one. A forward read that
 * reaches the end keeps the thread's details: agents catch up on a running thread that way.
 */
export function threadReadPageFor(
  scope: Pick<McpInvocationScope, "thread">,
  threadId: ThreadId,
  input: ThreadReadPosition,
  read: OrchestratorMcpThreadReadResult,
): OrchestratorMcpThreadReadPage {
  if (scope.thread === undefined) return read;
  const { thread, recentRuns, items, ...page } = read;
  const laterPage =
    input.itemId !== undefined ||
    (input.beforePosition === undefined
      ? (input.afterPosition ?? -1) >= 0 && read.hasMore
      : input.beforePosition < (thread?.itemCount ?? 0));
  return {
    ...page,
    ...(thread === undefined
      ? {}
      : {
          thread: laterPage
            ? { threadId: thread.threadId, title: thread.title, link: thread.link }
            : agentThreadDetail(thread),
        }),
    ...(recentRuns === undefined || recentRuns.length === 0
      ? {}
      : { recentRuns: recentRuns.map(agentThreadRun) }),
    items: items.map((item) => agentReadItem(threadId, item)),
  };
}

export function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  const pendingQuestionRequestIds = liveQuestionRequestIds(projection);
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: threadStatus(active?.status, latest?.status ?? "idle", shell.pendingBackgroundTasks),
    latestRunId: latest?.id ?? null,
    ...(shell.lastErrorClass == null ? {} : { lastErrorClass: shell.lastErrorClass }),
    ...(shell.usageLimitResetAt == null ? {} : { usageLimitResetAt: shell.usageLimitResetAt }),
    activeRunId: active?.id ?? null,
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    lastTitleRegeneration:
      projection.thread.lastTitleRegeneration == null
        ? null
        : {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(projection.thread),
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...threadRole(projection.thread),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    ...(pendingQuestionRequestIds.length === 0 ? {} : { pendingQuestionRequestIds }),
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadBackgroundWork(shell),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

export function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

export function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    executedModel: runExecutedModel(projection, run),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function turnItemText(item: OrchestrationV2TurnItem, noticeText?: string): string | null {
  switch (item.type) {
    case "notification": {
      const wakeText = noticeText === item.summary ? undefined : noticeText || undefined;
      return [item.summary, item.detail ?? wakeText]
        .filter((part) => part !== undefined)
        .join("\n");
    }
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachments = Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
        ([questionId, files]) =>
          files.length === 0
            ? []
            : [
                [
                  questionId,
                  files.map(({ type, id, name, mimeType, sizeBytes }) => ({
                    type,
                    id,
                    name,
                    mimeType,
                    sizeBytes,
                  })),
                ] as const,
              ],
      );
      // Answers lead, so a cut-off first page still shows them.
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(attachments.length === 0
          ? {}
          : { attachmentsByQuestionId: Object.fromEntries(attachments) }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the Hobotnica team: ${item.feedbackStatus}.`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: item.input,
        output: item.output,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function timelineItem(
  input:
    | {
        readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
        readonly maxChars: number;
        readonly messagesOnly: boolean;
        readonly textOffset?: number;
        /** The message behind a notification, whose row keeps only its summary. */
        readonly noticeText?: string | undefined;
        readonly messagesByThreadId: ReadonlyMap<
          ThreadId,
          OrchestrationV2ThreadProjection["messages"]
        >;
      }
    | { readonly excerpt: ThreadFindExcerpt; readonly maxChars: number },
): OrchestratorMcpThreadTimelineItem {
  if ("excerpt" in input) {
    const { sourceItemId, updatedAt, text, truncated, ...fields } = input.excerpt;
    const end = textPageEnd(text, 0, input.maxChars);
    return {
      ...fields,
      itemId: sourceItemId,
      updatedAt: DateTime.formatIso(updatedAt),
      title: null,
      createdBy: null,
      creationSource: null,
      text: text.slice(0, end),
      textTruncated: truncated || text.length > end,
      nextTextOffset: null,
    };
  }
  const item = input.row.item;
  const messageTool = input.messagesOnly && item.type === "dynamic_tool";
  const content = messageTool ? conversationToolContent(item) : undefined;
  const text = messageTool ? (content?.text ?? null) : turnItemText(item, input.noticeText);
  const offset = input.textOffset ?? 0;
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    type: input.row.item.type,
    status: input.row.item.status,
    title: messageTool ? (content?.title ?? null) : item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
  itemBytes: (item: OrchestratorMcpThreadTimelineItem) => number,
): OrchestratorMcpThreadTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => itemBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(timelineItem(input).title);
  const title = item.title;
  if (title === null || itemBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => itemBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_READ_RESULT_MAX_BYTES as `pageFor` returns it; `start` is the first kept index. Never
 * empty for a non-empty page.
 */
export function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
  pageFor: (read: OrchestratorMcpThreadReadResult) => OrchestratorMcpThreadReadPage,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const budget = Math.max(
    THREAD_READ_RESULT_MAX_BYTES - jsonBytes(pageFor({ ...envelope, items: [] })),
    THREAD_READ_RESULT_MAX_BYTES / 2,
  );
  const itemBytes = (item: OrchestratorMcpThreadTimelineItem) =>
    jsonBytes(pageFor({ items: [item], nextPosition: null, hasMore: false }).items[0]);
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += itemBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget, itemBytes));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

/**
 * How many leading rows of a thread list page fit THREAD_READ_RESULT_MAX_BYTES. Never zero for a
 * non-empty page, so paging always moves on.
 */
export function threadListRowsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadListResult, "threads" | "nextCursor">,
  rows: ReadonlyArray<OrchestratorMcpThreadListRow>,
): number {
  // The page ends with `null` or a cursor below `total`: count the wider of the two.
  let bytes = Math.max(
    jsonBytes({ ...envelope, threads: [], nextCursor: null }),
    jsonBytes({ ...envelope, threads: [], nextCursor: envelope.total }),
  );
  let count = 0;
  for (const row of rows) {
    bytes += jsonBytes(row) + (count === 0 ? 0 : 1);
    if (count > 0 && bytes > THREAD_READ_RESULT_MAX_BYTES) break;
    count += 1;
  }
  return count;
}

export const WAVE_PAGE_MAX_DETAIL = 8;
export const WAVE_PAGE_DETAIL_HINT =
  "Use detail: true for richer rows (up to 8 per page), seatIndexes for up to 8 selected seats, or seatIndex for one full task.";
const WAVE_EXCERPT_BYTES = 1_500;
// A compact row's summary. An accepted structured value above the excerpt size becomes a handle.
const COMPACT_SUMMARY_BYTES = 600;
const WAVE_LABEL_BYTES = 96;
// A shorter excerpt than this drops the member's other detail before cutting the summary further.
const WAVE_MIN_EXCERPT_BYTES = 256;
const WAVE_EXCERPT_MARKER = "...";
export const WAVE_PAGE_NEXT_PAGE =
  "More members remain: call task_status({ waveId, cursor: nextCursor }).";
export const WAVE_PAGE_NEXT_PAGE_DETAIL =
  "More members remain: call task_status({ waveId, cursor: nextCursor, detail: true }).";
export const WAVE_PAGE_NEXT_TRUNCATED =
  "Rows with summaryTruncated may omit structuredResult. Read one in full with task_status({ taskId }) or task_status({ waveId, seatIndex }).";
export const wavePageUnlisted = (seatIndex: number) =>
  `seatIndex ${seatIndex} has a task ID too long for any page, so its task is not listed.`;

export type WaveStatusMember = OrchestratorMcpWaveStatusResult["members"][number];

/** Bytes `value` adds to a tool result, which carries it as structuredContent and again as JSON text. */
export const toolResultBytes = (value: unknown) => {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json, "utf8") + Buffer.byteLength(JSON.stringify(json), "utf8") - 2;
};

/** The whole `CallToolResult` an MCP client receives for `result`. */
export const callToolResultBytes = (result: unknown) =>
  jsonBytes({
    isError: false,
    structuredContent: result,
    content: [{ type: "text", text: JSON.stringify(result) }],
  });

// FNV-1a binds a short cursor to a selection. Authorization still runs on every page.
const selectionDigest = (selection: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < selection.length; index++) {
    hash = Math.imul(hash ^ selection.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

export const encodeStatusCursor = (selection: string, offset: number) =>
  `${offset}.${selectionDigest(selection)}`;

/** A seat index for a wave or an input offset for a batch. */
export function decodeStatusCursor(cursor: string, selection: string): number | undefined {
  const match = /^(0|[1-9][0-9]{0,5})\.([0-9a-f]{8})$/u.exec(cursor);
  return match === null || match[2] !== selectionDigest(selection) ? undefined : Number(match[1]);
}

const waveExcerpt = (text: string | null) =>
  text === null ? null : truncateUtf8Head(text, WAVE_EXCERPT_BYTES, WAVE_EXCERPT_MARKER);

/** The member's summary cut to the longest excerpt `shape` keeps within `maxBytes`, if any. */
function longestSummaryWithin(
  summary: string | null,
  shape: (text: string | null) => WaveStatusMember,
  maxBytes: number,
  minBytes: number,
): WaveStatusMember | undefined {
  if (toolResultBytes(shape(null)) > maxBytes) return undefined;
  if (summary === null) return shape(null);
  const cut = (length: number) => truncateUtf8Head(summary, length, WAVE_EXCERPT_MARKER);
  const bytes = longestFitting(
    minBytes,
    Buffer.byteLength(summary, "utf8"),
    (length) => toolResultBytes(shape(cut(length))) <= maxBytes,
  );
  return bytes >= minBytes ? shape(cut(bytes)) : undefined;
}

type DetailedStatusRow = Extract<WaveStatusMember["task"], { childNodeId: unknown }>;

function excerptTaskResult(task: DetailedStatusRow, labelCut = false): DetailedStatusRow {
  const summary = waveExcerpt(task.summary);
  const latestTerminalSummary = waveExcerpt(task.latestTerminalSummary);
  const partialSummary = task.pause === undefined ? null : waveExcerpt(task.pause.partialSummary);
  const { structuredResult, pause, ...rest } = task;
  const excerpt = structuredExcerpt(structuredResult);
  const excerpted = {
    ...rest,
    ...(excerpt === undefined ? {} : { structuredResult: excerpt }),
    ...(pause === undefined ? {} : { pause: { ...pause, partialSummary } }),
    summary,
    latestTerminalSummary,
  };
  const cut =
    labelCut ||
    excerpt !== structuredResult ||
    summary !== task.summary ||
    latestTerminalSummary !== task.latestTerminalSummary ||
    partialSummary !== (task.pause?.partialSummary ?? null);
  return cut ? { ...excerpted, summaryTruncated: true } : excerpted;
}

/**
 * A full (`detail: true`) member cut to excerpts, then shrunk until it adds at most `maxBytes` to
 * the tool result: first the repeated terminal summary, then the summary, then optional detail.
 * Keep the structured result handle whenever it fits alongside the task ID.
 */
export function waveMemberWithin(entry: WaveStatusMember, maxBytes: number): WaveStatusMember {
  const label = entry.label === null ? null : truncateUtf8Head(entry.label, WAVE_LABEL_BYTES, "…");
  const member = { ...entry, label };
  const { task } = member;
  if (task === null || !("childNodeId" in task)) return member;
  const excerpted = excerptTaskResult(task, label !== entry.label);
  const { summary } = excerpted;
  const full = { ...member, task: excerpted };
  if (toolResultBytes(full) <= maxBytes) return full;
  const trimmed = { ...excerpted, latestTerminalSummary: null, summaryTruncated: true };
  const shorter = longestSummaryWithin(
    summary,
    (text) => ({ ...member, task: { ...trimmed, summary: text } }),
    maxBytes,
    WAVE_MIN_EXCERPT_BYTES,
  );
  if (shorter !== undefined) return shorter;
  const {
    structuredResult: _structuredResult,
    telemetry: _telemetry,
    workspace: _workspace,
    pause: _pause,
    warnings: _warnings,
    options: _options,
    ...core
  } = trimmed;
  const handle = structuredHandle(excerpted.structuredResult);
  const bare = (text: string | null) => ({
    ...member,
    task: { ...core, summary: text, ...(handle === undefined ? {} : { structuredResult: handle }) },
  });
  const reduced = longestSummaryWithin(summary, bare, maxBytes, 1);
  if (reduced !== undefined) return reduced;
  if (toolResultBytes(bare(null)) <= maxBytes) return bare(null);
  const { link: _link, remoteChild: _remoteChild, ...minimal } = bare(null).task;
  const smallest = { ...member, task: minimal };
  if (toolResultBytes(smallest) <= maxBytes) return smallest;
  return waveHandleTail(member, task, maxBytes);
}

/** The member reduced to its task handle, then without its label, then without its task. */
function waveHandleTail(
  member: WaveStatusMember,
  task: NonNullable<WaveStatusMember["task"]>,
  maxBytes: number,
): WaveStatusMember {
  const handle = {
    ...member,
    task: { taskId: task.taskId, status: task.status, summaryTruncated: true as const },
  };
  const structuredResult = structuredHandle(task.structuredResult);
  if (structuredResult !== undefined) {
    const review = { ...member, task: { ...handle.task, structuredResult } };
    if (toolResultBytes(review) <= maxBytes) return review;
    const unlabeled = { ...review, label: null };
    if (toolResultBytes(unlabeled) <= maxBytes) return unlabeled;
  }
  if (toolResultBytes(handle) <= maxBytes) return handle;
  const unlabeled = { ...handle, label: null };
  return toolResultBytes(unlabeled) <= maxBytes ? unlabeled : { ...unlabeled, task: null };
}

/** Only a pause its session can still continue gets a resume hint; the reducer refuses others. */
export function pausedTaskNext(result: OrchestratorMcpDelegateTaskResult): string | undefined {
  const { pause } = result;
  return result.status === "paused" &&
    pause !== undefined &&
    pause.canContinueInSession &&
    pause.requiredNativeSessionId !== null &&
    pause.remainingContinuations > 0
    ? `Paused. Continue with task_resume({ taskId, expectedSourceRunId: "${pause.sourceRunId}", clientRequestId }).`
    : undefined;
}

/** A batch page's `next` covers every row, so only the shared running-task hint rises to it. */
export function batchWake(next: string | undefined): string | undefined {
  return next === ORCHESTRATOR_MCP_RUNNING_TASK_NEXT ? next : undefined;
}

export function batchEnvelope(
  nextCursor: string | undefined,
  detail: boolean,
  wake: string | undefined,
  excerpt = false,
) {
  const next = [
    nextCursor &&
      `More tasks remain: call task_status({ taskIds, cursor: nextCursor${detail ? ", detail: true" : ""} }).`,
    excerpt && "Read the oversized task in full with task_status({ taskId }).",
    wake,
  ]
    .filter(Boolean)
    .join(" ");
  return { ...(nextCursor === undefined ? {} : { nextCursor }), ...(next === "" ? {} : { next }) };
}

export function oversizedBatchTask(
  result: OrchestratorMcpDelegateTaskResult,
  detail: boolean,
  maxBytes: number,
): OrchestratorMcpTaskBatchStatusResult["tasks"][number] | undefined {
  if (detail) {
    const excerpt = excerptTaskResult(result);
    if (toolResultBytes(excerpt) <= maxBytes) return excerpt;
  }
  const compact = { ...compactTaskResult(result), summaryTruncated: true };
  if (toolResultBytes(compact) <= maxBytes) return compact;
  const { taskId, status, childThreadId, workState } = result;
  const core = { taskId, status, childThreadId, workState, summary: null, summaryTruncated: true };
  const structuredResult = structuredHandle(result.structuredResult);
  if (structuredResult !== undefined && toolResultBytes({ ...core, structuredResult }) <= maxBytes)
    return { ...core, structuredResult };
  return toolResultBytes(core) <= maxBytes ? core : undefined;
}

/** The full record's allowlisted keys, for a batch or wave row the agent may only skim. */
export function compactTaskResult(
  result: OrchestratorMcpDelegateTaskResult,
): OrchestratorMcpCompactTaskResult {
  const summary =
    result.summary === null
      ? null
      : truncateUtf8Head(result.summary, COMPACT_SUMMARY_BYTES, WAVE_EXCERPT_MARKER);
  const { structuredResult, pause } = result;
  const excerpt = structuredExcerpt(structuredResult);
  const truncated =
    summary !== result.summary ||
    excerpt !== structuredResult ||
    (pause?.partialSummary ?? null) !== null ||
    result.summaryTruncated === true;
  return {
    taskId: result.taskId,
    childThreadId: result.childThreadId,
    ...(result.remoteChild === undefined ? {} : { remoteChild: result.remoteChild }),
    ...(result.link === undefined ? {} : { link: result.link }),
    status: result.status,
    workState: result.workState,
    ...(result.cancellationReason === undefined
      ? {}
      : { cancellationReason: result.cancellationReason }),
    ...(isTerminalDelegatedTaskStatus(result.status) || result.latestTerminalStatus === null
      ? {}
      : { latestTerminalStatus: result.latestTerminalStatus }),
    summary,
    ...(truncated ? { summaryTruncated: true } : {}),
    ...(excerpt === undefined || excerpt.status === "not_requested"
      ? {}
      : { structuredResult: excerpt }),
    ...(pause === undefined
      ? {}
      : {
          pause: {
            sourceRunId: pause.sourceRunId,
            reason: pause.reason,
            canContinueInSession: pause.canContinueInSession,
            remainingContinuations: pause.remainingContinuations,
          },
        }),
    ...(result.hasPendingQuestion ? { hasPendingQuestion: true as const } : {}),
    ...(result.pendingApproval === null ? {} : { pendingApproval: result.pendingApproval }),
    ...(result.workspace === undefined ? {} : { workspace: compactWorkspace(result.workspace) }),
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    ...(result.usageLimit === undefined ? {} : { usageLimit: result.usageLimit }),
  };
}

function compactWorkspace(
  workspace: NonNullable<OrchestratorMcpDelegateTaskResult["workspace"]>,
): NonNullable<OrchestratorMcpCompactTaskResult["workspace"]> {
  if (workspace.status === "unavailable") return workspace;
  return {
    status: workspace.status,
    branch: workspace.branch,
    worktreePath: workspace.worktreePath,
    headCommitSha: workspace.headCommitSha,
    commitCount: workspace.commitCount,
    dirtyFileCount: workspace.dirtyFileCount,
  };
}

function structuredExcerpt(result: OrchestratorMcpCompactTaskResult["structuredResult"]) {
  return result !== undefined && "value" in result && jsonBytes(result) > WAVE_EXCERPT_BYTES
    ? acceptedHandle(result)
    : result;
}

function structuredHandle(result: OrchestratorMcpCompactTaskResult["structuredResult"]) {
  if (result?.status !== "accepted") return undefined;
  return "value" in result ? acceptedHandle(result) : result;
}

/** The compact handle of an accepted structured value a row does not inline. */
function acceptedHandle(
  result: Extract<DelegatedStructuredResult, { status: "accepted" }>,
): OrchestratorMcpStructuredResultHandle {
  const verdict = verdictHandle(result);
  return {
    status: "accepted",
    sourceRunId: result.sourceRunId,
    valueOmitted: true,
    ...(verdict === undefined ? {} : { verdict }),
  };
}

/**
 * A compact row shrunk until it adds at most `maxBytes` to the tool result: the row, then
 * `summary: null` with an inline accepted value replaced by its handle, then the task handle.
 */
export function compactWaveMemberWithin(
  entry: WaveStatusMember,
  maxBytes: number,
): WaveStatusMember {
  const label = entry.label === null ? null : truncateUtf8Head(entry.label, WAVE_LABEL_BYTES, "…");
  const member = { ...entry, label };
  const { task } = member;
  if (task === null || !("childThreadId" in task) || "childNodeId" in task) return member;
  const row = label === entry.label ? task : { ...task, summaryTruncated: true as const };
  if (toolResultBytes({ ...member, task: row }) <= maxBytes) return { ...member, task: row };
  const { structuredResult } = row;
  const reduced: OrchestratorMcpCompactTaskResult = {
    ...row,
    ...(structuredResult !== undefined && "value" in structuredResult
      ? { structuredResult: acceptedHandle(structuredResult) }
      : {}),
    summary: null,
    summaryTruncated: true,
  };
  if (toolResultBytes({ ...member, task: reduced }) <= maxBytes) {
    return { ...member, task: reduced };
  }
  return waveHandleTail(member, task, maxBytes);
}

export const waveCounts = (statuses: ReadonlyArray<WaveStatusMember["status"]>) => {
  const counts = {
    total: statuses.length,
    pending: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    skipped: 0,
  };
  for (const status of statuses) {
    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "interrupted" ||
      status === "skipped"
    ) {
      counts[status] += 1;
    } else {
      counts.pending += 1;
    }
  }
  return counts;
};

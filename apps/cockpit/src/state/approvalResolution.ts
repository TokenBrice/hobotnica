import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2PendingRuntimeRequestSummary,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireProviderApprovalDecision,
  WireProviderApprovalOption,
  WireProviderRequestKind,
} from "@hobotnica/contracts/cockpitWireTypes";
import type { Translator } from "../i18n/index.ts";
import type { AttentionInboxRow } from "./attentionInbox.ts";
import { rootSession } from "./chatWorkspace.ts";
import {
  findChildAttentionOwner,
  isLiveShellThread,
  type ChildPendingOperatorAction,
} from "./shellReducer.ts";
import { syncingRequestRefusalMessage } from "./store/warmRootCache.ts";
import type { CockpitStoreState } from "./store/types.ts";
import type { ApprovalStrikeCandidate } from "./triageBlastRadius.ts";

// Only plain command and file requests may be answered inline from the palette; everything else goes to Triage.
export const INLINE_APPROVAL_KINDS: ReadonlySet<string> = new Set([
  "command",
  "file-change",
  "file-read",
]);

export const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<WireProviderApprovalOption> = [
  { decision: "accept", label: "Approve" },
  { decision: "acceptForSession", label: "Approve Session" },
  { decision: "decline", label: "Deny" },
];

export const APPROVAL_KIND_LABEL: Readonly<Record<WireProviderRequestKind, string>> = {
  command: "COMMAND",
  "file-change": "FILE CHANGE",
  "file-read": "FILE READ",
  "mcp-elicitation": "MCP INPUT",
  permission: "PERMISSION",
};

export type TrayCardKind = "approval" | "question" | "secret" | "paused";

export interface InlineApproval {
  readonly threadId: string;
  readonly requestId: string;
  readonly payloadKey: string;
}

export interface ReviewedApproval extends ApprovalStrikeCandidate {
  readonly baseSig: string;
  readonly approvalSig: string | null;
  readonly resolved: boolean;
}

export interface ApprovalTargetSignature {
  readonly baseSig: string;
  readonly approvalSig: string | null;
}

const NO_APPROVAL_ITEMS: ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem> =
  new Map();

const approvalItemsByProjection = new WeakMap<
  WireOrchestrationV2ThreadProjection,
  ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem>
>();

type RequestSyncState = Pick<CockpitStoreState, "activeThread" | "rootThreadsById" | "shell">;

/**
 * Whether `threadId`, or the root that owns it, shows a cached projection that has not caught up.
 * Its pending requests may already be answered, so they stay locked until the root synchronizes.
 */
export function isAwaitingRequestSync(state: RequestSyncState, threadId: string): boolean {
  const isWarming = (id: string | null) => id !== null && rootSession(state, id).warming === true;
  if (isWarming(threadId)) return true;
  const thread = state.shell.threadsById[threadId];
  if (
    thread?.lineage.relationshipToParent === "subagent" &&
    (isWarming(thread.lineage.rootThreadId) ||
      isWarming(findChildAttentionOwner(state.shell.threadsById, thread)))
  ) {
    return true;
  }
  // The shell may not list the child, while the warming root's own projection still does.
  return [state.activeThread, ...Object.values(state.rootThreadsById)].some(
    (root) =>
      root.warming === true &&
      root.projection?.subagents.some((subagent) => subagent.childThreadId === threadId) === true,
  );
}

/** Whether a request of `threadId`, shown under `rootThreadId`, is current enough to answer. */
export function isRequestSynchronized(
  state: RequestSyncState,
  rootThreadId: string,
  threadId: string,
): boolean {
  return threadId === rootThreadId
    ? rootSession(state, rootThreadId).synchronized
    : state.shell.synchronized &&
        rootSession(state, rootThreadId).warming !== true &&
        !isAwaitingRequestSync(state, threadId);
}

/** Refuses an answer to a pending request while its thread is still catching up. */
export function assertRequestsSynchronized(state: RequestSyncState, threadId: string): void {
  if (isAwaitingRequestSync(state, threadId)) {
    throw new Error(syncingRequestRefusalMessage());
  }
}

export function approvalItemKey(threadId: string, requestId: string): string {
  return `${threadId}\n${requestId}`;
}

export function toStrikeApprovalKind(kind: string): WireProviderRequestKind {
  return Object.hasOwn(APPROVAL_KIND_LABEL, kind)
    ? (kind as WireProviderRequestKind)
    : "permission";
}

export function formatTrayCardKindLabel(kind: TrayCardKind): string {
  switch (kind) {
    case "paused":
      return "Paused";
    case "approval":
      return "Approval";
    case "question":
      return "Question";
    case "secret":
      return "Secret";
  }
}

/** Approval kinds are wire codes, so each known one maps to its own catalog entry. */
export function formatAttentionActionKindLabel(
  kind: NonNullable<AttentionInboxRow["action"]>["kind"] | null,
  t: Translator,
): string {
  switch (kind) {
    case null:
      return t("MORE");
    case "approval":
      return t("APPROVAL");
    case "question":
      return t("QUESTION");
    case "secret":
      return t("SECRET");
    case "paused_task":
      return t("PAUSED_TASK");
  }
}

export function hasApprovalOptionWarning(
  options: ReadonlyArray<WireProviderApprovalOption>,
): boolean {
  return options.some(
    (option) => typeof option.warning === "string" && option.warning.trim().length > 0,
  );
}

export function getWarnedApprovalOptions(
  options: ReadonlyArray<WireProviderApprovalOption>,
): ReadonlyArray<WireProviderApprovalOption> {
  return options.filter(
    (option) => typeof option.warning === "string" && option.warning.trim().length > 0,
  );
}

export function isApprovalEscalated(
  item: Pick<WireOrchestrationV2ApprovalRequestTurnItem, "fullAccessOverride" | "pushHooks">,
): boolean {
  return item.fullAccessOverride !== undefined || item.pushHooks !== undefined;
}

/** Approval items the hydrated projection already holds, keyed by owning thread and request. */
export function indexApprovalItems(
  projection: WireOrchestrationV2ThreadProjection | null,
): ReadonlyMap<string, WireOrchestrationV2ApprovalRequestTurnItem> {
  if (projection === null) return NO_APPROVAL_ITEMS;
  const cached = approvalItemsByProjection.get(projection);
  if (cached !== undefined) return cached;
  const items = new Map<string, WireOrchestrationV2ApprovalRequestTurnItem>();
  for (const item of projection.turnItems) {
    if (item.type !== "approval_request") continue;
    items.set(approvalItemKey(item.threadId || projection.thread.id, item.requestId), item);
  }
  for (const row of projection.visibleTurnItems) {
    if (row.item.type !== "approval_request") continue;
    const threadId = row.sourceThreadId || row.item.threadId || projection.thread.id;
    items.set(approvalItemKey(threadId, row.item.requestId), row.item);
  }
  approvalItemsByProjection.set(projection, items);
  return items;
}

export function findApprovalItem(
  projection: WireOrchestrationV2ThreadProjection | null,
  requestId: string,
  threadId?: string,
): WireOrchestrationV2ApprovalRequestTurnItem | null {
  if (projection === null) return null;
  if (threadId !== undefined) {
    return indexApprovalItems(projection).get(approvalItemKey(threadId, requestId)) ?? null;
  }
  for (const item of projection.turnItems) {
    if (item.type === "approval_request" && item.requestId === requestId) return item;
  }
  for (const projected of projection.visibleTurnItems) {
    const item = projected.item;
    if (item.type === "approval_request" && item.requestId === requestId) return item;
  }
  return null;
}

/**
 * Verifies a loaded approval request is live, pending, restricted to plain command/file kinds,
 * carries no full-access override, push hooks, or option warnings, and offers accept + decline.
 */
export function isSafeInlineApproval(
  request: WireOrchestrationV2RuntimeRequest | null | undefined,
  item: WireOrchestrationV2ApprovalRequestTurnItem | null,
): boolean {
  if (
    request === undefined ||
    request === null ||
    request.status !== "pending" ||
    !INLINE_APPROVAL_KINDS.has(request.kind) ||
    request.responseCapability.type !== "live"
  ) {
    return false;
  }
  if (item === null || !INLINE_APPROVAL_KINDS.has(item.requestKind) || isApprovalEscalated(item)) {
    return false;
  }
  const options = item.options ?? DEFAULT_APPROVAL_OPTIONS;
  if (hasApprovalOptionWarning(options)) return false;
  const decisions = new Set<WireProviderApprovalDecision>(options.map((option) => option.decision));
  return decisions.has("accept") && decisions.has("decline");
}

export function inboxRowBaseSignature(row: AttentionInboxRow): string {
  return JSON.stringify([
    "inbox",
    row.key,
    row.thread.projectId,
    row.thread.id,
    row.destination,
    row.thread.worktreePath,
    row.action?.kind ?? null,
    row.action?.id ?? null,
    row.action?.summary ?? null,
    row.action?.createdAt ?? null,
  ]);
}

export function buildApprovalSignature(
  item: WireOrchestrationV2ApprovalRequestTurnItem | null,
  runtime: WireOrchestrationV2RuntimeRequest | null | undefined,
): string | null {
  if (item === null) return null;
  return JSON.stringify([
    item.id,
    item.requestId,
    item.runId,
    item.nodeId,
    item.startedAt,
    item.requestKind,
    item.title,
    item.reason ?? null,
    item.prompt ?? null,
    item.appName ?? null,
    item.deferredWork ?? null,
    item.fullAccessOverride ?? null,
    item.pushHooks ?? null,
    item.options ?? null,
    runtime?.id ?? null,
    runtime?.kind ?? null,
    runtime?.createdAt ?? null,
    runtime?.nodeId ?? null,
    runtime?.providerTurnId ?? null,
    runtime?.nativeRequestRef ?? null,
    runtime?.responseCapability ?? null,
  ]);
}

/**
 * Inline approval is offered only when the loaded projection proves a live, pending command or
 * file request whose options carry no warning, no full-access override, and no push hooks.
 */
export function resolveInlineApproval(
  row: AttentionInboxRow,
  projections: ReadonlyArray<WireOrchestrationV2ThreadProjection | null>,
): InlineApproval | null {
  const action = row.action;
  if (action === null || action.kind !== "approval") return null;
  const projection = projections.find((candidate) => candidate?.thread.id === row.thread.id);
  if (!projection) return null;
  const request = projection.runtimeRequests.find((candidate) => candidate.id === action.id);
  const item = findApprovalItem(projection, action.id, row.thread.id);
  if (!isSafeInlineApproval(request, item) || request === undefined || item === null) {
    return null;
  }
  const approvalSig = buildApprovalSignature(item, request);
  const payloadKey = JSON.stringify([inboxRowBaseSignature(row), row.label, approvalSig]);
  return { threadId: row.thread.id, requestId: action.id, payloadKey };
}

/**
 * Reviews a row against every loaded projection. While none covers its thread, `retained` stands in
 * as long as the shell row is unchanged, so leaving a root thread does not forget its review. A
 * parent that mirrors the item carries no runtime request, so it may only confirm that review.
 */
export function reviewApproval(
  row: AttentionInboxRow,
  projections: ReadonlyArray<WireOrchestrationV2ThreadProjection | null>,
  retained?: ReviewedApproval | undefined,
): ReviewedApproval | null {
  const action = row.action;
  if (action?.kind !== "approval") return null;
  const threadId = row.thread.id;
  const baseSig = inboxRowBaseSignature(row);
  const own = projections.find((projection) => projection?.thread.id === threadId) ?? null;
  let item = findApprovalItem(own, action.id, threadId);
  if (own === null) {
    for (const projection of projections) {
      item ??= findApprovalItem(projection, action.id, threadId);
    }
    if (
      retained?.baseSig === baseSig &&
      (item === null ||
        (isApprovalItemOpen(item) &&
          buildApprovalSignature(item, retained.request) === retained.approvalSig))
    ) {
      return retained;
    }
  }
  const request = own?.runtimeRequests.find((candidate) => candidate.id === action.id) ?? null;
  return {
    key: row.key,
    threadId,
    projectId: row.thread.projectId,
    requestId: action.id,
    checkout: row.thread.worktreePath,
    item,
    request,
    baseSig,
    approvalSig: buildApprovalSignature(item, request),
    resolved:
      (request !== null &&
        (request.status !== "pending" || request.responseCapability.type !== "live")) ||
      (item !== null && !isApprovalItemOpen(item)),
  };
}

function isApprovalItemOpen(item: WireOrchestrationV2ApprovalRequestTurnItem): boolean {
  return item.status === "waiting" || item.status === "pending" || item.status === "running";
}

/** Reviews worth keeping once their thread unloads; returns `current` when nothing changed. */
export function retainReviews(
  current: ReadonlyMap<string, ReviewedApproval>,
  candidates: ReadonlyArray<ReviewedApproval>,
): ReadonlyMap<string, ReviewedApproval> {
  const next = new Map(
    candidates.flatMap((candidate) => {
      if (candidate.approvalSig === null) return [];
      const kept = current.get(candidate.key);
      return [
        [
          candidate.key,
          kept !== undefined &&
          kept.resolved === candidate.resolved &&
          isSameApproval(kept, candidate)
            ? kept
            : candidate,
        ] as const,
      ];
    }),
  );
  return next.size === current.size && [...next].every(([key, value]) => current.get(key) === value)
    ? current
    : next;
}

/** Whether the shell still lists the reviewed request as pending and answerable while it runs. */
function isRequestLive(
  review: ReviewedApproval,
  thread: WireOrchestrationV2ThreadShell | undefined,
): boolean {
  const { request } = review;
  if (request?.status !== "pending" || request.responseCapability.type !== "live") return false;
  if (!isLiveShellThread(thread)) return false;
  // The shell names one pending request per thread; its siblings only appear as operator actions.
  const pending = thread.pendingRuntimeRequest;
  if (!pending) return false;
  if (pending.id === review.requestId) {
    return pending.kind === request.kind && pending.blocking !== false;
  }
  return (thread.pendingOperatorActions ?? []).some(
    (action) => action.kind === "approval" && action.id === review.requestId,
  );
}

/**
 * True when a re-fetched turn item still is the approval the operator reviewed. Turn items can lag
 * a withdrawn request, so the thread's current shell must also list it.
 */
export function confirmsReview(
  review: ReviewedApproval,
  fetched: WireOrchestrationV2TurnItem | null,
  thread: WireOrchestrationV2ThreadShell | undefined,
): boolean {
  return (
    isRequestLive(review, thread) &&
    fetched?.type === "approval_request" &&
    isApprovalItemOpen(fetched) &&
    buildApprovalSignature(fetched, review.request) === review.approvalSig
  );
}

function isSameApproval(left: ApprovalTargetSignature, right: ApprovalTargetSignature): boolean {
  return left.baseSig === right.baseSig && left.approvalSig === right.approvalSig;
}

/** A check made before details loaded (`approvalSig: null`) carries over to the loaded approval. */
export function isCheckCurrent(
  check: ApprovalTargetSignature | undefined,
  candidate: ReviewedApproval | undefined,
): boolean {
  return (
    check !== undefined &&
    candidate !== undefined &&
    !candidate.resolved &&
    check.baseSig === candidate.baseSig &&
    (check.approvalSig === null || check.approvalSig === candidate.approvalSig)
  );
}

/** Drops stale checks and pins the rest to the loaded approval; returns `current` if unchanged. */
export function reconcileChecks(
  current: ReadonlyMap<string, ApprovalTargetSignature>,
  candidates: ReadonlyMap<string, ReviewedApproval>,
): ReadonlyMap<string, ApprovalTargetSignature> {
  let changed = false;
  const next = new Map<string, ApprovalTargetSignature>();
  for (const [key, check] of current) {
    const candidate = candidates.get(key);
    if (candidate === undefined || !isCheckCurrent(check, candidate)) {
      changed = true;
      continue;
    }
    const pinned = isSameApproval(check, candidate)
      ? check
      : { baseSig: candidate.baseSig, approvalSig: candidate.approvalSig };
    if (pinned !== check) changed = true;
    next.set(key, pinned);
  }
  return changed ? next : current;
}

export function matchesReviewedTarget(
  target: ApprovalTargetSignature,
  current: ReviewedApproval | null,
): current is ReviewedApproval {
  return current !== null && !current.resolved && isSameApproval(target, current);
}

export function deriveRuntimeRequestTurnItemId(requestId: string): string {
  return `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
}

export function resolveChildActionItemId(child: ChildPendingOperatorAction): string {
  if (child.kind === "secret") return child.id;
  const fromChild = (child as { readonly itemId?: string | null }).itemId;
  if (typeof fromChild === "string" && fromChild.length > 0) return fromChild;
  const fromRequest = (child.request as { readonly itemId?: string | null } | null)?.itemId;
  if (typeof fromRequest === "string" && fromRequest.length > 0) return fromRequest;
  return deriveRuntimeRequestTurnItemId(child.id);
}

export function toCardRuntimeRequest(
  summary: WireOrchestrationV2PendingRuntimeRequestSummary | WireOrchestrationV2RuntimeRequest,
  fetchedItem: WireOrchestrationV2TurnItem | null,
): WireOrchestrationV2RuntimeRequest {
  if ("responseCapability" in summary) {
    return summary;
  }
  const responseCapability: WireOrchestrationV2RuntimeRequest["responseCapability"] =
    fetchedItem?.type === "user_input_request" && fetchedItem.responseMode === "message"
      ? { type: "message" }
      : { type: "live", providerSessionId: "" };
  return {
    id: summary.id,
    nodeId: fetchedItem?.nodeId ?? "",
    providerTurnId: fetchedItem?.providerTurnId ?? null,
    nativeRequestRef: fetchedItem?.nativeItemRef ?? null,
    kind: summary.kind,
    status: "pending",
    responseCapability,
    createdAt: summary.createdAt,
    resolvedAt: null,
  };
}

export function toChildCardRuntimeRequest(
  child: ChildPendingOperatorAction,
  fetchedItem: WireOrchestrationV2TurnItem | null,
): WireOrchestrationV2RuntimeRequest {
  if (child.request !== null) {
    return toCardRuntimeRequest(child.request, fetchedItem);
  }
  const kind: WireOrchestrationV2RuntimeRequest["kind"] =
    child.kind === "question"
      ? "user_input"
      : fetchedItem?.type === "approval_request"
        ? fetchedItem.requestKind
        : "permission";
  const responseCapability: WireOrchestrationV2RuntimeRequest["responseCapability"] =
    fetchedItem?.type === "user_input_request" && fetchedItem.responseMode === "message"
      ? { type: "message" }
      : { type: "live", providerSessionId: "" };
  return {
    id: child.id,
    nodeId: fetchedItem?.nodeId ?? "",
    providerTurnId: fetchedItem?.providerTurnId ?? null,
    nativeRequestRef: fetchedItem?.nativeItemRef ?? null,
    kind,
    status: "pending",
    responseCapability,
    createdAt: child.createdAt,
    resolvedAt: null,
  };
}

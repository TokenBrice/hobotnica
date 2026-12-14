import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2PendingRuntimeRequestSummary,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
  WireProviderApprovalDecision,
  WireProviderApprovalOption,
  WireProviderRequestKind,
} from "@hobotnica/contracts/cockpitWireTypes";
import type { Translator } from "../i18n/index.ts";
import type { AttentionInboxRow } from "./attentionInbox.ts";
import type { ChildPendingOperatorAction } from "./shellReducer.ts";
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

export function reviewApproval(
  row: AttentionInboxRow,
  projection: WireOrchestrationV2ThreadProjection | null,
): ReviewedApproval | null {
  const action = row.action;
  if (action?.kind !== "approval") return null;
  const threadId = row.thread.id;
  const item = findApprovalItem(projection, action.id, threadId);
  const runtime =
    projection?.thread.id === threadId
      ? projection.runtimeRequests.find((candidate) => candidate.id === action.id)
      : undefined;
  const baseSig = inboxRowBaseSignature(row);
  const approvalSig = buildApprovalSignature(item, runtime);
  const resolved =
    (runtime !== undefined &&
      (runtime.status !== "pending" || runtime.responseCapability.type !== "live")) ||
    (item !== null &&
      item.status !== "waiting" &&
      item.status !== "pending" &&
      item.status !== "running");
  return {
    key: row.key,
    threadId,
    requestId: action.id,
    checkout: row.thread.worktreePath,
    item,
    baseSig,
    approvalSig,
    resolved,
  };
}

export function approvalCheckedSignature(candidate: ApprovalTargetSignature): string {
  return JSON.stringify([candidate.baseSig, candidate.approvalSig]);
}

export function matchesReviewedTarget(
  target: ApprovalTargetSignature,
  current: ReviewedApproval | null,
): current is ReviewedApproval {
  return (
    current !== null &&
    !current.resolved &&
    target.baseSig === current.baseSig &&
    target.approvalSig === current.approvalSig
  );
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

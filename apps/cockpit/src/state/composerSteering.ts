import type { ActiveMessageAction, ComposerSendIntent } from "./cockpitHelpers.ts";
import { useCockpitStore } from "./cockpitStore.ts";

export type RunIdentity =
  | { readonly phase: "idle"; readonly runId: null; readonly activeAttemptId: null }
  | { readonly phase: "active"; readonly runId: string; readonly activeAttemptId: string | null }
  | { readonly phase: "active_unknown"; readonly runId: null; readonly activeAttemptId: null };

export type RunChangeKind = "run_ended" | "run_replaced" | "run_started";

export interface RunChangeReview {
  readonly kind: RunChangeKind;
  readonly anchoredRunId: string | null;
  readonly currentRunId: string | null;
  readonly anchoredAttemptId: string | null;
  readonly currentAttemptId: string | null;
}

export type FeedbackPhase =
  | "pending"
  | "accepted"
  | "requested"
  | "confirmed"
  | "stopped"
  | "failed"
  | "warn";

export interface ReceiptPresentation {
  readonly phase: FeedbackPhase;
  readonly stageLabel: string;
}

const IDLE_RUN: RunIdentity = { phase: "idle", runId: null, activeAttemptId: null };
const ACTIVE_UNKNOWN_RUN: RunIdentity = {
  phase: "active_unknown",
  runId: null,
  activeAttemptId: null,
};
const MAX_TRACKED_DRAFTS = 128;

export function resolveRunIdentity(
  hasActiveRun: boolean,
  activeRunId: string | null,
  shellActiveRunId?: string | null,
  activeAttemptId?: string | null,
): RunIdentity {
  if (!hasActiveRun) return IDLE_RUN;
  const resolvedId = activeRunId ?? shellActiveRunId ?? null;
  if (resolvedId !== null) {
    return {
      phase: "active",
      runId: resolvedId,
      activeAttemptId: activeRunId !== null ? (activeAttemptId ?? null) : null,
    };
  }
  return ACTIVE_UNKNOWN_RUN;
}

function sameRunIdentity(a: RunIdentity | null, b: RunIdentity | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.phase === b.phase && a.runId === b.runId && a.activeAttemptId === b.activeAttemptId;
}

/** True when a draft has no anchor yet, or when initial hydration binds a real run or attempt ID. */
export function shouldBindOrUpgradeAnchor(
  anchor: RunIdentity | null,
  current: RunIdentity,
): boolean {
  if (anchor === null) return true;
  if (anchor.phase === "active_unknown" && current.phase === "active") return true;
  return (
    anchor.phase === "active" &&
    current.phase === "active" &&
    anchor.runId === current.runId &&
    anchor.activeAttemptId === null &&
    current.activeAttemptId !== null
  );
}

export function evaluateRunChange(
  anchor: RunIdentity | null,
  current: RunIdentity,
): RunChangeReview | null {
  if (anchor === null) return null;
  if (anchor.phase === "idle") {
    if (current.phase === "idle") return null;
    return {
      kind: "run_started",
      anchoredRunId: null,
      currentRunId: current.runId,
      anchoredAttemptId: null,
      currentAttemptId: current.activeAttemptId,
    };
  }
  if (current.phase === "idle") {
    return {
      kind: "run_ended",
      anchoredRunId: anchor.runId,
      currentRunId: null,
      anchoredAttemptId: anchor.activeAttemptId,
      currentAttemptId: null,
    };
  }
  if (
    anchor.phase === "active" &&
    current.phase === "active" &&
    (anchor.runId !== current.runId ||
      (anchor.activeAttemptId !== null &&
        current.activeAttemptId !== null &&
        anchor.activeAttemptId !== current.activeAttemptId))
  ) {
    return {
      kind: "run_replaced",
      anchoredRunId: anchor.runId,
      currentRunId: current.runId,
      anchoredAttemptId: anchor.activeAttemptId,
      currentAttemptId: current.activeAttemptId,
    };
  }
  return null;
}

/** Final synchronous guard at submit time against both rendered and live store run identity. */
export function isSubmissionConsistentWithLiveRun(input: {
  readonly intent: ComposerSendIntent;
  readonly anchor: RunIdentity | null;
  readonly renderedRun: RunIdentity;
  readonly liveRun: RunIdentity | null;
}): boolean {
  if (input.anchor !== null && evaluateRunChange(input.anchor, input.renderedRun) !== null) {
    return false;
  }
  const effectiveRun = input.liveRun ?? input.renderedRun;
  if (
    input.liveRun !== null &&
    evaluateRunChange(input.anchor ?? input.renderedRun, input.liveRun) !== null
  ) {
    return false;
  }
  if ((input.intent === "steer" || input.intent === "restart") && effectiveRun.phase === "idle") {
    return false;
  }
  if (input.intent === "send" && effectiveRun.phase !== "idle") {
    return false;
  }
  return true;
}

/** Distinguishes provider-pending acceptance/requests from confirmed delivery or failure. */
export function classifyDeliveryReceipt(receipt: string | null): ReceiptPresentation | null {
  if (receipt === null) return null;
  switch (receipt) {
    case "Message accepted. Waiting for delivery details.":
      return { phase: "accepted", stageLabel: "Accepted" };
    case "Starting as a new turn":
      return { phase: "accepted", stageLabel: "Starting" };
    case "Steer pending. Waiting for provider.":
      return { phase: "requested", stageLabel: "Waiting" };
    case "Steer requested":
      return { phase: "requested", stageLabel: "Requested" };
    case "Interrupt & restart requested":
      return { phase: "warn", stageLabel: "Requested" };
    case "Queued to steer when ready":
      return { phase: "requested", stageLabel: "Pending" };
    case "Message queued":
      return { phase: "confirmed", stageLabel: "Queued" };
    case "Queued turn started":
    case "Sent as a new turn":
      return { phase: "confirmed", stageLabel: "Delivered" };
    case "Run restarted":
      return { phase: "confirmed", stageLabel: "Confirmed" };
    case "Queued message cancelled":
    case "Run cancelled":
    case "Run interrupted":
    case "Run rolled back":
      return { phase: "stopped", stageLabel: "Stopped" };
    case "Message cancelled. Delivery unconfirmed.":
      return { phase: "failed", stageLabel: "Unconfirmed" };
    case "Message delivery failed":
    case "Run failed before it started":
    case "Run failed":
    case "Run failed after restart request":
      return { phase: "failed", stageLabel: "Failed" };
    default:
      return { phase: "requested", stageLabel: "Notice" };
  }
}

export function classifyStopStatus(stopStatus: string | null): ReceiptPresentation | null {
  if (stopStatus === null) return null;
  if (stopStatus === "Stop unconfirmed. Provider has not responded.") {
    return { phase: "failed", stageLabel: "Unconfirmed" };
  }
  return { phase: "warn", stageLabel: "Waiting" };
}

export function submittingFeedbackMessage(intent: ComposerSendIntent): string {
  switch (intent) {
    case "steer":
      return "Sending steer request...";
    case "restart":
      return "Sending interrupt & restart request...";
    case "queue":
      return "Queueing follow-up...";
    case "send":
      return "Sending message...";
  }
}

export interface RunChangeCopy {
  readonly badge: string;
  readonly message: string;
  readonly usesShortcut: boolean;
}

export function runChangeCopy(
  kind: RunChangeKind,
  activeAction: ActiveMessageAction,
): RunChangeCopy {
  if (kind === "run_ended") {
    return {
      badge: "Run ended",
      message: "Run ended. Draft kept. Enter now sends a new turn.",
      usesShortcut: false,
    };
  }
  if (kind === "run_started") {
    if (activeAction === "steer") {
      return {
        badge: "Run started",
        message: "Run started. Draft kept. Enter now queues · {shortcut} steers.",
        usesShortcut: true,
      };
    }
    if (activeAction === "restart") {
      return {
        badge: "Run started",
        message: "Run started. Draft kept. Enter now queues · {shortcut} interrupts & restarts.",
        usesShortcut: true,
      };
    }
    return {
      badge: "Run started",
      message: "Run started. Draft kept. Enter or {shortcut} now queues.",
      usesShortcut: true,
    };
  }
  if (activeAction === "steer") {
    return {
      badge: "Run changed",
      message: "Run changed. Draft kept. Enter queues · {shortcut} steers the new run.",
      usesShortcut: true,
    };
  }
  if (activeAction === "restart") {
    return {
      badge: "Run changed",
      message:
        "Run changed. Draft kept. Enter queues · {shortcut} interrupts & restarts the new run.",
      usesShortcut: true,
    };
  }
  return {
    badge: "Run changed",
    message: "Run changed. Draft kept. Enter or {shortcut} queues for the new run.",
    usesShortcut: true,
  };
}

// Ephemeral per-draft steering state survives hide/reveal (e.g. Focus or Constellation detours).
const anchorsByDraftKey = new Map<string, RunIdentity>();
const sentMessageByDraftKey = new Map<string, string>();
const listeners = new Set<() => void>();
let storeWatcherAttached = false;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function pruneMapCap<T>(map: Map<string, T>): void {
  while (map.size > MAX_TRACKED_DRAFTS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function ensureStoreWatcher(): void {
  if (storeWatcherAttached) return;
  storeWatcherAttached = true;
  useCockpitStore.subscribe((state, previous) => {
    if (
      state.draftsByThreadId === previous.draftsByThreadId &&
      state.pendingUploadsByDraftKey === previous.pendingUploadsByDraftKey &&
      state.authStatus === previous.authStatus
    )
      return;
    let changed = false;
    const isFreshReset =
      state.activeThread.threadId === null &&
      Object.keys(state.rootThreadsById).length === 0 &&
      Object.keys(state.draftsByThreadId).length === 0 &&
      Object.keys(state.pendingUploadsByDraftKey).length === 0;
    if (isFreshReset || state.authStatus === "unauthenticated") {
      if (anchorsByDraftKey.size > 0 || sentMessageByDraftKey.size > 0) {
        anchorsByDraftKey.clear();
        sentMessageByDraftKey.clear();
        changed = true;
      }
    } else if (anchorsByDraftKey.size > 0) {
      for (const draftKey of Array.from(anchorsByDraftKey.keys())) {
        const draft = state.draftsByThreadId[draftKey];
        const uploads = state.pendingUploadsByDraftKey[draftKey];
        const hasContent =
          (draft?.text.trim().length ?? 0) > 0 ||
          (draft?.attachments.length ?? 0) > 0 ||
          (uploads?.length ?? 0) > 0;
        if (!hasContent) {
          anchorsByDraftKey.delete(draftKey);
          changed = true;
        }
      }
    }
    if (changed) notifyListeners();
  });
}

export function subscribeComposerSteering(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getDraftRunAnchor(draftKey: string): RunIdentity | null {
  return anchorsByDraftKey.get(draftKey) ?? null;
}

export function setDraftRunAnchor(draftKey: string, identity: RunIdentity): void {
  ensureStoreWatcher();
  const existing = anchorsByDraftKey.get(draftKey) ?? null;
  if (sameRunIdentity(existing, identity)) return;
  anchorsByDraftKey.set(draftKey, identity);
  pruneMapCap(anchorsByDraftKey);
  notifyListeners();
}

export function ensureDraftRunAnchor(draftKey: string, identity: RunIdentity): void {
  const existing = anchorsByDraftKey.get(draftKey) ?? null;
  if (!shouldBindOrUpgradeAnchor(existing, identity)) return;
  setDraftRunAnchor(draftKey, identity);
}

export function clearDraftRunAnchor(draftKey: string): void {
  if (!anchorsByDraftKey.delete(draftKey)) return;
  notifyListeners();
}

export function getSentMessageId(draftKey: string): string | null {
  return sentMessageByDraftKey.get(draftKey) ?? null;
}

export function setSentMessageId(draftKey: string, messageId: string | null): void {
  if (messageId === null) {
    if (!sentMessageByDraftKey.delete(draftKey)) return;
    notifyListeners();
    return;
  }
  ensureStoreWatcher();
  if (sentMessageByDraftKey.get(draftKey) === messageId) return;
  sentMessageByDraftKey.set(draftKey, messageId);
  pruneMapCap(sentMessageByDraftKey);
  notifyListeners();
}

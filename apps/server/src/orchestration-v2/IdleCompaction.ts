import {
  isListedThreadLineage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type RunId,
} from "@hobotnica/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@hobotnica/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export interface IdleCompactionWindow {
  readonly runId: RunId;
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  readonly providerSessionId: NonNullable<OrchestrationV2ProviderThread["providerSessionId"]>;
  readonly nativeSessionId: string;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly usageSampleUpdatedAt: string;
  readonly promptCacheExpiresAt: string;
  readonly quotaSelectionRevision: IdleCompactionRecords["thread"]["quotaSelectionRevision"];
  readonly startMs: number;
}

export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
): IdleCompactionWindow | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this Claude session.
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  const nativeSessionId = providerThread.nativeThreadRef?.nativeId;
  const sample = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .toSorted(
      (left, right) =>
        Date.parse(right.tokenUsage!.updatedAt) - Date.parse(left.tokenUsage!.updatedAt) ||
        right.ordinal - left.ordinal,
    )[0];
  const usage = sample?.tokenUsage;
  if (
    nativeSessionId == null ||
    nativeSessionId.trim().length === 0 ||
    latestRun.activeAttemptId === null ||
    sample?.runAttemptId !== latestRun.activeAttemptId ||
    usage?.providerSessionId == null ||
    usage.providerSessionId !== providerThread.providerSessionId
  )
    return null;
  // A cache hit without creation reports no TTL, so the next expiry is unknown.
  if (usage.usedTokens < MIN_CONTEXT_TOKENS || usage.promptCacheExpiresAt === undefined)
    return null;
  const endMs = Date.parse(usage.promptCacheExpiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    providerThreadId: providerThread.id,
    providerSessionId: usage.providerSessionId,
    nativeSessionId,
    providerTurnId: sample.id,
    usageSampleUpdatedAt: usage.updatedAt,
    promptCacheExpiresAt: usage.promptCacheExpiresAt,
    quotaSelectionRevision: thread.quotaSelectionRevision,
    startMs: endMs - LEAD_MS,
  };
}

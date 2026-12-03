import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import {
  threadIssueKeyOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";

// Mirrors the rows and filters of listLinkedIssueThreads.
function linkedKeys(thread: OrchestrationV2AppThread): ReadonlyArray<string> {
  if (thread.deletedAt !== null || thread.lineage.sideChat === true) return [];
  return [
    ...visibleThreadPullRequests(thread.pullRequests ?? []).map(threadPullRequestKeyOf),
    ...(thread.issues ?? []).map(threadIssueKeyOf),
  ].toSorted();
}

function linkedThreadsView(
  thread: OrchestrationV2AppThread,
  keys: ReadonlyArray<string>,
): string | null {
  if (keys.length === 0) return null;
  const settled = thread.settledAt !== null || thread.settledOverride === "settled";
  return JSON.stringify([
    keys,
    thread.title,
    thread.projectId,
    thread.archivedAt !== null,
    settled,
  ]);
}

/**
 * Tells how a domain event changed `pullRequests.linkedThreads` and `issues.linkedThreads`
 * answers, so readers can refresh on change instead of polling. `reordered` means activity on a linked thread, or on one whose links
 * are unknown since a restart, which can reorder answers. A thread's first full event after a
 * restart counts as a change, since its earlier links are unknown.
 */
export function makeLinkedThreadsChangeDetector() {
  const views = new Map<ThreadId, string | null>();
  // Last activity of each thread with visible links.
  const activeAt = new Map<ThreadId, number>();
  const active = (threadId: ThreadId, at: DateTime.Utc): boolean => {
    const previous = activeAt.get(threadId);
    if (previous === undefined) return false;
    const millis = DateTime.toEpochMillis(at);
    if (millis <= previous) return false;
    activeAt.set(threadId, millis);
    return true;
  };
  return (event: OrchestrationV2DomainEvent): "changed" | "reordered" | null => {
    // The projection stamps every non-thread event as the thread's activity. A thread not seen
    // since startup may be linked already, since history is not replayed.
    if (!event.type.startsWith("thread.")) {
      if (!views.has(event.threadId)) return "reordered";
      return active(event.threadId, event.occurredAt) ? "reordered" : null;
    }
    if (!("lineage" in event.payload)) return null;
    const thread = event.payload;
    const view = linkedThreadsView(thread, linkedKeys(thread));
    const known = views.has(event.threadId) || event.type === "thread.created";
    const previous = views.get(event.threadId) ?? null;
    if (event.type === "thread.deleted") views.delete(event.threadId);
    else views.set(event.threadId, view);
    if (view === null) activeAt.delete(event.threadId);
    if (!known || view !== previous) {
      if (view !== null) activeAt.set(event.threadId, DateTime.toEpochMillis(thread.updatedAt));
      return "changed";
    }
    return active(event.threadId, thread.updatedAt) ? "reordered" : null;
  };
}

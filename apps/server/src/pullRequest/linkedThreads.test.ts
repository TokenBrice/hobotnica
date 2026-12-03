import {
  ProjectId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadPullRequestLink,
} from "@hobotnica/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { makeLinkedThreadsChangeDetector } from "./linkedThreads.ts";

it("signals linked-thread changes only when a linked answer could change", () => {
  const now = DateTime.makeUnsafe("2026-11-12T00:00:00.000Z");
  const threadId = ThreadId.make("thread-a");
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "acme/web",
    number: 7,
    url: "https://github.com/acme/web/pull/7",
    source: "agent",
    linkedAt: "2026-11-12T00:00:00.000Z",
    snapshot: null,
    stack: null,
  };
  const base = {
    id: threadId,
    projectId: ProjectId.make("project-a"),
    title: "Thread A",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: now,
  } as unknown as OrchestrationV2AppThread;
  const event = (
    type: OrchestrationV2DomainEvent["type"],
    payload: Partial<OrchestrationV2AppThread>,
  ) => ({ type, threadId, payload: { ...base, ...payload } }) as OrchestrationV2DomainEvent;
  const changed = makeLinkedThreadsChangeDetector();

  expect(
    [
      event("thread.metadata-updated", { title: "Unlinked rename" }),
      event("thread.pull-request-synced", { pullRequests: [link] }),
      event("thread.pull-request-synced", {
        pullRequests: [{ ...link, watch: { since: "2026-11-12T00:00:00.000Z" } as never }],
      }),
      event("thread.visited", { pullRequests: [link] }),
      event("thread.pinned", { pullRequests: [link], settledAt: now }),
      { type: "thread.pull-request-link-updated", threadId, payload: link } as never,
      event("thread.metadata-updated", { pullRequests: [link], title: "Renamed" }),
      event("thread.settled", { pullRequests: [link], title: "Renamed", settledAt: now }),
      event("thread.pull-request-synced", {
        pullRequests: [{ ...link, source: "stack-dismissed" }],
        title: "Renamed",
        settledAt: now,
      }),
      event("thread.deleted", { pullRequests: [], deletedAt: now }),
    ].map(changed),
  ).toEqual([
    "changed",
    "changed",
    null,
    null,
    "changed",
    null,
    "changed",
    "changed",
    "changed",
    null,
  ]);

  const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ENG-7" };
  const issueLinks = makeLinkedThreadsChangeDetector();
  expect(
    [
      event("thread.created", {}),
      event("thread.issue-synced", { issues: [issue as never] }),
      event("thread.issue-synced", { issues: [issue as never] }),
      event("thread.issue-synced", { issues: [] }),
    ].map(issueLinks),
  ).toEqual([null, "changed", null, "changed"]);

  const afterRestart = makeLinkedThreadsChangeDetector();
  expect(afterRestart(event("thread.created", { title: "New" }))).toBe(null);
  expect(
    makeLinkedThreadsChangeDetector()(
      event("thread.deleted", { pullRequests: [], deletedAt: now }),
    ),
  ).toBe("changed");
});

it("signals when activity reorders the threads linked to a pull request", () => {
  const at = (second: number) => DateTime.makeUnsafe(`2026-11-12T00:00:0${second}.000Z`);
  const link = {
    host: "github.com",
    repository: "acme/web",
    number: 7,
    url: "https://github.com/acme/web/pull/7",
    source: "agent",
  };
  const thread = (id: string, second: number, pullRequests: ReadonlyArray<unknown> = [link]) =>
    ({
      type: "thread.pull-request-synced",
      threadId: ThreadId.make(id),
      payload: {
        id: ThreadId.make(id),
        projectId: ProjectId.make("project-a"),
        title: id,
        lineage: { rootThreadId: ThreadId.make(id) },
        pullRequests,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
        updatedAt: at(second),
      },
    }) as unknown as OrchestrationV2DomainEvent;
  const activity = (id: string, second: number) =>
    ({
      type: "message.updated",
      threadId: ThreadId.make(id),
      occurredAt: at(second),
    }) as unknown as OrchestrationV2DomainEvent;
  const changed = makeLinkedThreadsChangeDetector();
  changed(thread("a", 1));
  changed(thread("b", 2));

  expect(
    [
      { ...thread("a", 3), type: "thread.pinned" } as OrchestrationV2DomainEvent,
      activity("a", 4),
      activity("b", 5),
      activity("b", 5),
      // Seen since startup without links, so its activity can't reorder an answer.
      thread("unlinked", 5, []),
      activity("unlinked", 6),
      // Not seen since startup, so it may be linked from before the restart.
      activity("persisted", 6),
    ].map(changed),
  ).toEqual(["reordered", "reordered", "reordered", null, "changed", null, "reordered"]);

  // Other threads linked to the pull request may have had no event since the restart.
  const afterRestart = makeLinkedThreadsChangeDetector();
  afterRestart(thread("a", 2));
  expect(
    afterRestart({ ...thread("a", 6), type: "thread.pinned" } as OrchestrationV2DomainEvent),
  ).toBe("reordered");
});

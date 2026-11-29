import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadPullRequestLink,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { subscribeWatchBaselines } from "./PullRequestWatchReactor.ts";

it.effect("queues only distinct PRs during a transcript burst", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const baselines = yield* subscribeWatchBaselines(sink, () => false);
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "owner/repo",
      number,
      url: `https://github.com/owner/repo/pull/${number}`,
      source: "agent",
      linkedAt: at,
      snapshot: null,
      stack: null,
      watch: {
        startedAt: at,
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: at,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      },
    });
    const thread = (threadId: ThreadId): OrchestrationV2AppThread => ({
      id: threadId,
      projectId: ProjectId.make("project:council"),
      title: threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });
    const a = ThreadId.make("thread:council-a");
    const b = ThreadId.make("thread:council-b");
    const first = link(12);
    const second = link(13);
    const watched = (threadId: ThreadId, index: number): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:pr:${index}`),
      type: "thread.pull-request-synced",
      threadId,
      occurredAt: now,
      payload: { ...thread(threadId), pullRequests: threadId === a ? [first] : [first, second] },
    });
    yield* sink.write({
      events: [a, b].map((threadId) => ({
        id: EventId.make(`event:created:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread(threadId),
      })),
    });
    yield* sink.write({
      events: Array.from({ length: 100 }, (_, index) => ({
        id: EventId.make(`event:delta:${index}`),
        type: "message.updated",
        threadId: a,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:council"),
          threadId: a,
          runId: null,
          nodeId: null,
          role: "assistant",
          text: `delta ${index}`,
          attachments: [],
          streaming: true,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      })),
    });
    assert.equal(yield* baselines.size, 0);
    yield* sink.write({ events: [watched(a, 1), watched(a, 2), watched(b, 3)] });
    assert.equal(yield* baselines.size, 2);
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(first));
    yield* sink.write({ events: [watched(a, 4)] });
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(second));
    assert.equal(yield* baselines.take, threadPullRequestKeyOf(first));
  }).pipe(
    Effect.provide(
      EventSink.layer.pipe(
        Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

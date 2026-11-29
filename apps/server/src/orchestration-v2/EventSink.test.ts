import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const message = (threadId: ThreadId, now: DateTime.Utc, sequence: number) => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "message.updated" as const,
    threadId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:${sequence}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant" as const,
      text: "delta",
      attachments: [],
      streaming: true,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: now,
      updatedAt: now,
    },
  },
});

it.effect("routes events to their thread subscriptions and releases the last route", () =>
  Effect.gen(function* () {
    const routes = EventSink.makeThreadEventRoutes();
    const first = ThreadId.make("thread:a");
    const second = ThreadId.make("thread:b");
    const now = yield* DateTime.now;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const a = yield* routes.subscribe(first);
        const b = yield* routes.subscribe(second);
        yield* Effect.scoped(routes.subscribe(first));
        assert.isTrue(routes.has(first));
        yield* routes.publish([
          message(second, now, 1),
          message(first, now, 2),
          message(second, now, 3),
        ]);
        assert.deepEqual(
          (yield* PubSub.takeUpTo(a, 10)).map((event) => event.sequence),
          [2],
        );
        assert.deepEqual(
          (yield* PubSub.takeUpTo(b, 10)).map((event) => event.sequence),
          [1, 3],
        );
      }),
    );
    assert.isFalse(routes.has(first));
    assert.isFalse(routes.has(second));
  }),
);

it.effect(
  "delivers a committed batch to the thread stream and listeners when one listener throws",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:listener");
      const now = yield* DateTime.now;
      const seed = message(threadId, now, 1).event;
      yield* sink.write({ events: [seed] });
      const pull = yield* Stream.toPull(sink.stream({ threadId }).pipe(Stream.rechunk(1)));
      assert.equal((yield* pull)[0].event.id, seed.id);

      const seen: EventId[] = [];
      yield* sink.listen("message.updated", () => {
        throw new Error("listener failed");
      });
      yield* sink.listen("message.updated", (event) => {
        seen.push(event.id);
      });

      const events = [message(threadId, now, 2).event, message(threadId, now, 3).event];
      const written = yield* sink.write({ events });
      assert.deepEqual(
        written.map(({ event }) => event.id),
        seen,
      );
      assert.deepEqual(
        seen,
        events.map((event) => event.id),
      );
      assert.deepEqual([...(yield* pull), ...(yield* pull)], written);
    }).pipe(Effect.provide(layer)),
);

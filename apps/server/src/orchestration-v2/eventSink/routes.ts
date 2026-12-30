import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { replayAndBufferProjectedLiveEvents } from "../../lib/LiveStreamBudget.ts";
import { projectStoredEventForWire } from "../WireProjection.ts";
import * as EventStore from "../EventStore.ts";

/**
 * `withTurnItems` drops message and node streaming updates; `lifecycle` also drops
 * turn-item updates. Both keep every other event in commit order.
 */
export type ReactorEventStream = "withTurnItems" | "lifecycle";

const reactorReads = (reactor: ReactorEventStream, stored: OrchestrationV2StoredEvent) =>
  stored.event.type !== "message.updated" &&
  stored.event.type !== "node.updated" &&
  (reactor === "withTurnItems" || stored.event.type !== "turn-item.updated");

export interface EventStreamInput {
  readonly threadId?: ThreadId;
  readonly afterSequence?: number;
  readonly eventType?: OrchestrationV2DomainEvent["type"];
  /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
  readonly bounded?: boolean;
  /** Skips streaming progress that background reactors never read. */
  readonly reactor?: ReactorEventStream;
}

/** Listeners enqueue work synchronously after commit, without a global event subscription. */
export type ListenToEvents = <Type extends OrchestrationV2DomainEvent["type"]>(
  type: Type,
  listener: (event: OrchestrationV2DomainEvent & { readonly type: Type }) => void,
) => Effect.Effect<void, never, Scope.Scope>;

function makeRoutes<Key, A>(makePubSub: Effect.Effect<PubSub.PubSub<A>>) {
  const routes = new Map<Key, { readonly pubsub: PubSub.PubSub<A>; subscribers: number }>();
  const subscribe = (key: Key) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const existing = routes.get(key);
        if (existing !== undefined) {
          existing.subscribers += 1;
          return existing.pubsub;
        }
        const created = yield* makePubSub;
        const route = routes.get(key) ?? { pubsub: created, subscribers: 0 };
        route.subscribers += 1;
        routes.set(key, route);
        return route.pubsub;
      }),
      () =>
        Effect.sync(() => {
          const route = routes.get(key)!;
          route.subscribers -= 1;
          if (route.subscribers === 0) routes.delete(key);
        }),
    ).pipe(Effect.flatMap(PubSub.subscribe));
  const notify = (key: Key, item: A) =>
    Effect.suspend(() => {
      const route = routes.get(key);
      return route === undefined ? Effect.void : PubSub.publish(route.pubsub, item);
    });
  return {
    subscribe,
    notify,
    has: (key: Key) => routes.has(key),
    active: () => routes.size > 0,
  };
}

function makeThreadEventRoutes() {
  const routes = makeRoutes<ThreadId, OrchestrationV2StoredEvent>(PubSub.unbounded());
  const publish = (events: ReadonlyArray<OrchestrationV2StoredEvent>) =>
    routes.active()
      ? Effect.forEach(events, (stored) => routes.notify(stored.event.threadId, stored), {
          discard: true,
        })
      : Effect.void;
  return { subscribe: routes.subscribe, publish, has: routes.has };
}

/**
 * Live event routes and catch-up streams. Nothing here commits: `EventSink` owns every write and
 * calls `publishLiveEvents` while it holds the publish lane.
 */
export const makeEventRoutes = Effect.fnUntraced(function* (
  eventStore: EventStore.EventStoreV2["Service"],
) {
  const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
  const liveReactorEvents = {
    withTurnItems: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
    lifecycle: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
  } satisfies Record<ReactorEventStream, PubSub.PubSub<OrchestrationV2StoredEvent>>;
  const threadRoutes = makeThreadEventRoutes();
  const eventTypeRoutes = makeRoutes<
    OrchestrationV2DomainEvent["type"],
    OrchestrationV2StoredEvent
  >(PubSub.unbounded());
  const ledgerRoutes = makeRoutes<ThreadId, void>(PubSub.sliding(1));
  const listeners = new Map<
    OrchestrationV2DomainEvent["type"],
    Set<(event: OrchestrationV2DomainEvent) => void>
  >();
  const listen: ListenToEvents = (type, listener) => {
    const notify = (event: OrchestrationV2DomainEvent) =>
      listener(event as Parameters<typeof listener>[0]);
    return Effect.acquireRelease(
      Effect.sync(() => {
        const registered = listeners.get(type) ?? new Set();
        registered.add(notify);
        listeners.set(type, registered);
        return registered;
      }),
      (registered) =>
        Effect.sync(() => {
          registered.delete(notify);
          if (registered.size === 0) listeners.delete(type);
        }),
    ).pipe(Effect.asVoid);
  };

  const publishLiveEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      ledgerChangedThreads: ReadonlySet<ThreadId>,
    ) {
      yield* PubSub.publishAll(liveEvents, events);
      const withTurnItems = events.filter((stored) => reactorReads("withTurnItems", stored));
      if (withTurnItems.length > 0) {
        yield* PubSub.publishAll(liveReactorEvents.withTurnItems, withTurnItems);
        const lifecycle = withTurnItems.filter((stored) => reactorReads("lifecycle", stored));
        if (lifecycle.length > 0) {
          yield* PubSub.publishAll(liveReactorEvents.lifecycle, lifecycle);
        }
      }
      if (eventTypeRoutes.active()) {
        yield* Effect.forEach(
          events,
          (stored) => eventTypeRoutes.notify(stored.event.type, stored),
          { discard: true },
        );
      }
      yield* threadRoutes.publish(events);
      if (ledgerRoutes.active() && ledgerChangedThreads.size > 0) {
        yield* Effect.forEach(ledgerChangedThreads, (id) => ledgerRoutes.notify(id, undefined), {
          discard: true,
        });
      }
      for (const { event } of events) {
        for (const notify of listeners.get(event.type) ?? []) {
          yield* Effect.try({
            try: () => notify(event),
            catch: (cause) => ({ cause }),
          }).pipe(
            Effect.catch(({ cause }) =>
              Effect.logWarning("orchestration-v2.event-listener-failed", {
                eventType: event.type,
                eventId: event.id,
                cause,
              }),
            ),
          );
        }
      }
    });

  const catchUp = (input: {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly threadId?: ThreadId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly failOnPruned: boolean;
  }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
    const pageSize = 256;
    // Pruning keeps each stream's newest row, so a cursor at the high water missed nothing.
    const checksPruning = input.failOnPruned && input.throughSequence > input.afterSequence;
    const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
      Stream.unwrap(
        eventStore
          .read({
            afterSequence,
            throughSequence: input.throughSequence,
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
            limit: pageSize,
          })
          .pipe(
            Stream.runCollect,
            Effect.map((chunk) => Array.from(chunk)),
            (page) =>
              checksPruning
                ? EventStore.readUnprunedPage({
                    afterSequence,
                    page,
                    prunedThroughSequence: eventStore.prunedThroughSequence,
                  })
                : page,
            Effect.map((events) => {
              if (events.length === 0) {
                return Stream.empty;
              }
              const current = Stream.fromIterable(events);
              const last = events.at(-1)?.sequence ?? input.throughSequence;
              return events.length < pageSize || last >= input.throughSequence
                ? current
                : Stream.concat(current, loop(last));
            }),
          ),
      );
    return loop(input.afterSequence);
  };

  const stream = (input?: EventStreamInput) => {
    const afterSequence = input?.afterSequence ?? 0;
    const reactor = input?.reactor;
    const matches = (stored: OrchestrationV2StoredEvent) =>
      (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
      (input?.eventType === undefined || stored.event.type === input.eventType) &&
      (reactor === undefined || reactorReads(reactor, stored));
    const replay = (throughSequence: number, failOnPruned: boolean) =>
      catchUp({
        failOnPruned,
        afterSequence,
        throughSequence,
        ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
        ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
      }).pipe(Stream.filter(matches));
    return Stream.unwrap(
      Effect.gen(function* () {
        const threadId = input?.threadId;
        const failOnPruned = yield* EventStore.FailOnPrunedCatchUp;
        const subscribe =
          threadId !== undefined
            ? threadRoutes.subscribe(threadId)
            : input?.eventType !== undefined
              ? eventTypeRoutes.subscribe(input.eventType)
              : PubSub.subscribe(reactor === undefined ? liveEvents : liveReactorEvents[reactor]);
        const latestSequence = eventStore.latestSequence(
          threadId === undefined ? undefined : { threadId },
        );
        if (input?.bounded === true) {
          return replayAndBufferProjectedLiveEvents({
            subscribe,
            latestSequence,
            afterSequence,
            filter: matches,
            replay: (throughSequence) => replay(throughSequence, failOnPruned),
            project: projectStoredEventForWire,
          });
        }
        const subscription = yield* subscribe;
        const highWater = yield* latestSequence;
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
          Stream.filter(matches),
        );
        return Stream.concat(replay(highWater, failOnPruned), live);
      }),
    );
  };

  const streamRunLedgerChanges = (threadId: ThreadId): Stream.Stream<void> =>
    Stream.unwrap(
      ledgerRoutes
        .subscribe(threadId)
        .pipe(
          Effect.map((subscription) =>
            Stream.make(undefined).pipe(Stream.concat(Stream.fromSubscription(subscription))),
          ),
        ),
    );

  return { listen, publishLiveEvents, stream, streamRunLedgerChanges };
});

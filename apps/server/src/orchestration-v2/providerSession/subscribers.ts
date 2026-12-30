import type { ThreadId } from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { LiveSessionEntry, ProviderSessionEventSignal } from "./sessionTypes.ts";

export const makeSubscribers = Effect.gen(function* () {
  const layerScope = yield* Effect.scope;
  const nextSubscriberId = yield* Ref.make(0);
  const subscriberReleaseCleanup = new WeakMap<
    Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
    Effect.Effect<void>
  >();
  const closedQueues = new WeakSet<Queue.Queue<ProviderSessionEventSignal, Cause.Done>>();
  /** Flush markers each subscriber has yet to reach. */
  const unreachedFlushes = new WeakMap<
    Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
    Set<Effect.Effect<void>>
  >();

  // Run afterDrain at most once, when the last closing subscriber finishes draining.
  const attachAfterDrain = (
    queues: Iterable<Queue.Queue<ProviderSessionEventSignal, Cause.Done>>,
    afterDrain: Effect.Effect<void>,
  ): Effect.Effect<void> => {
    const targets = [...queues];
    if (targets.length === 0) return Effect.void;
    const open = targets.filter((queue) => !closedQueues.has(queue));
    const runAfterDrain = Effect.forkIn(Effect.interruptible(afterDrain), layerScope).pipe(
      Effect.asVoid,
    );
    if (open.length === 0) return runAfterDrain;
    let remaining = open.length;
    const onSubscriberClosed = Effect.suspend(() => {
      remaining -= 1;
      return remaining === 0 ? runAfterDrain : Effect.void;
    });
    for (const queue of open) {
      subscriberReleaseCleanup.set(queue, onSubscriberClosed);
    }
    return Effect.void;
  };

  const publishToSubscribers = (
    subscribers: Ref.Ref<ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>>,
    signal: ProviderSessionEventSignal,
  ) =>
    Ref.get(subscribers).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), (queue) => Queue.offer(queue, signal), {
          discard: true,
        }),
      ),
    );

  /** Runs the marker's acknowledgement once every current subscriber reached it or closed. */
  const publishFlushMarker = Effect.fn("ProviderSessionManager.publishFlushMarker")(function* (
    subscribers: LiveSessionEntry["eventSubscribers"],
    marker: Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "output.flushed" }>,
  ) {
    const queues = [...(yield* Ref.get(subscribers)).values()];
    let waiting = queues.length;
    if (waiting === 0) return yield* marker.acknowledge;
    for (const queue of queues) {
      const unreached = unreachedFlushes.get(queue) ?? new Set();
      unreachedFlushes.set(queue, unreached);
      const acknowledge: Effect.Effect<void> = Effect.suspend(() => {
        if (!unreached.delete(acknowledge)) return Effect.void;
        waiting -= 1;
        return waiting === 0 ? marker.acknowledge : Effect.void;
      });
      unreached.add(acknowledge);
      const offered = yield* Queue.offer(queue, {
        type: "event",
        event: { ...marker, acknowledge },
      });
      if (!offered) yield* acknowledge;
    }
  });

  const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
    entry: LiveSessionEntry,
    detail: string,
    afterDrain: Effect.Effect<void>,
    cause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>,
    detachedThreadId?: ThreadId,
  ) {
    const error = new ProviderAdapter.ProviderAdapterEventStreamError({
      driver: entry.runtime.driver,
      providerSessionId: entry.runtime.providerSessionId,
      raisedByT3: true,
      ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
      cause: detail,
    });
    const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
    yield* attachAfterDrain(subscribers.values(), afterDrain);
    yield* Effect.forEach(
      subscribers.values(),
      (queue) =>
        Queue.offer(queue, {
          type: "failure",
          cause: cause ?? Cause.fail(error),
        }),
      { discard: true },
    );
  });

  // Server shutdown interrupts subscribers rather than ending them: a
  // cleanly ended stream without a terminal fails its run, while an
  // interrupted one leaves run settlement to restart recovery.
  const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(function* (
    entry: LiveSessionEntry,
  ) {
    const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
    yield* Effect.forEach(
      subscribers.values(),
      (queue) => Queue.clear(queue).pipe(Effect.andThen(Queue.interrupt(queue))),
      { discard: true },
    );
  });

  // Server shutdown intentionally clears them; a provider-announced Stop
  // must let consumers drain them before the stream completes.
  const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
    entry: LiveSessionEntry,
    afterDrain: Effect.Effect<void>,
  ) {
    const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
    yield* attachAfterDrain(subscribers.values(), afterDrain);
    yield* Effect.forEach(subscribers.values(), (queue) => Queue.end(queue), { discard: true });
  });

  const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
    function* (
      subscribers: Ref.Ref<
        ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
      >,
    ): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2EventSubscription> {
      const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
      const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
      yield* Ref.update(subscribers, (current) => {
        const updated = new Map(current);
        updated.set(subscriberId, queue);
        return updated;
      });
      const close = Ref.modify(subscribers, (current) => {
        if (!current.has(subscriberId)) {
          return [false, current] as const;
        }
        const updated = new Map(current);
        updated.delete(subscriberId);
        return [true, updated] as const;
      }).pipe(
        Effect.flatMap((removed) =>
          removed
            ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
            : Effect.void,
        ),
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach([...(unreachedFlushes.get(queue) ?? [])], (reached) => reached, {
              discard: true,
            }),
          ),
        ),
        // Forked in layerScope so the consumer's run failure is not ordered behind release cleanup.
        Effect.andThen(
          Effect.suspend(() => {
            closedQueues.add(queue);
            const cleanup = subscriberReleaseCleanup.get(queue);
            subscriberReleaseCleanup.delete(queue);
            return cleanup ?? Effect.void;
          }),
        ),
      );
      const events = Stream.fromQueue(queue).pipe(
        Stream.mapEffect((signal) =>
          signal.type === "event" ? Effect.succeed(signal.event) : Effect.failCause(signal.cause),
        ),
        Stream.ensuring(close),
      );
      return { events, close } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
    },
  );

  return {
    publishToSubscribers,
    publishFlushMarker,
    failSubscribers,
    interruptSubscribers,
    endSubscribers,
    makeEventSubscription,
  };
});

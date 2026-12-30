import type {
  OrchestrationV2SubagentTelemetryError,
  OrchestrationV2SubagentTelemetryFrame,
  OrchestrationV2SubscribeSubagentTelemetryInput,
  SubagentTelemetryEntry,
  ThreadId,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { matchesFilter } from "./subagentTelemetryReducer.ts";

export const SUBAGENT_HUB_COCKPIT_THROTTLE_MS = 250;
export const SUBAGENT_HUB_BRIDGE_THROTTLE_MS = 125;

interface Subscriber {
  readonly parentThreadId: ThreadId | undefined;
  readonly bridge: boolean;
  readonly dirtyKeys: Set<string>;
  readonly removedKeys: Set<string>;
  readonly pendingSupersedes: Map<string, string>;
  readonly wake: Queue.Queue<void>;
  readonly urgentWake: Queue.Queue<void>;
  urgent: boolean;
}

export interface TelemetrySubscriberHubOptions {
  readonly entries: ReadonlyMap<string, SubagentTelemetryEntry>;
  readonly cockpitThrottleMs: number;
  readonly bridgeThrottleMs: number;
}

export function createTelemetrySubscriberHub({
  entries,
  cockpitThrottleMs,
  bridgeThrottleMs,
}: TelemetrySubscriberHubOptions) {
  const subscribers = new Set<Subscriber>();

  const notifySubscribers = (
    upserted: ReadonlyArray<SubagentTelemetryEntry>,
    removed: ReadonlyArray<string>,
    urgentBridge: boolean,
  ) =>
    Effect.forEach(
      subscribers,
      (subscriber) => {
        let changed = false;
        for (const entry of upserted) {
          if (matchesFilter(entry, subscriber.parentThreadId)) {
            subscriber.removedKeys.delete(entry.key);
            subscriber.dirtyKeys.add(entry.key);
            if (typeof entry.supersedes === "string" && entry.supersedes.length > 0) {
              subscriber.pendingSupersedes.set(entry.key, entry.supersedes);
            }
            changed = true;
          }
        }
        for (const key of removed) {
          subscriber.dirtyKeys.delete(key);
          subscriber.pendingSupersedes.delete(key);
          subscriber.removedKeys.add(key);
          changed = true;
        }
        if (!changed) return Effect.void;
        if (subscriber.bridge && urgentBridge) {
          subscriber.urgent = true;
          return Queue.offer(subscriber.wake, undefined).pipe(
            Effect.andThen(Queue.offer(subscriber.urgentWake, undefined)),
            Effect.asVoid,
          );
        }
        return Queue.offer(subscriber.wake, undefined).pipe(Effect.asVoid);
      },
      { discard: true },
    );

  const subscribeInternal = (
    parentThreadId: ThreadId | undefined,
    bridge: boolean,
  ): Stream.Stream<OrchestrationV2SubagentTelemetryFrame, OrchestrationV2SubagentTelemetryError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const wake = yield* Queue.sliding<void>(1);
        const urgentWake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          parentThreadId,
          bridge,
          dirtyKeys: new Set<string>(),
          removedKeys: new Set<string>(),
          pendingSupersedes: new Map<string, string>(),
          wake,
          urgentWake,
          urgent: false,
        };
        subscribers.add(subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            subscribers.delete(subscriber);
          }),
        );

        const initialNowMs = yield* Clock.currentTimeMillis;
        const initialEntries = [...entries.values()].filter((entry) =>
          matchesFilter(entry, parentThreadId),
        );
        const initialFrame: OrchestrationV2SubagentTelemetryFrame = {
          type: "snapshot",
          entries: initialEntries,
          serverTimeMs: initialNowMs,
        };

        const throttleMs = bridge ? bridgeThrottleMs : cockpitThrottleMs;
        let lastEmitAtMs: number | undefined = initialNowMs;

        const nextBatch = Effect.gen(function* () {
          yield* Queue.take(wake);
          if (!subscriber.urgent && lastEmitAtMs !== undefined && throttleMs > 0) {
            const now = yield* Clock.currentTimeMillis;
            const elapsed = now - lastEmitAtMs;
            if (elapsed < throttleMs) {
              const waitMs = throttleMs - elapsed;
              if (bridge) {
                yield* Queue.take(urgentWake).pipe(
                  Effect.asVoid,
                  Effect.timeoutOption(waitMs),
                  Effect.asVoid,
                );
              } else {
                yield* Effect.sleep(waitMs);
              }
            }
          }
          subscriber.urgent = false;
          // Drain any stale urgent signal accumulated before emission without blocking.
          yield* Queue.clear(urgentWake);

          const emitNowMs = yield* Clock.currentTimeMillis;
          lastEmitAtMs = emitNowMs;

          const frames: Array<OrchestrationV2SubagentTelemetryFrame> = [];
          if (subscriber.removedKeys.size > 0) {
            const keys = [...subscriber.removedKeys];
            subscriber.removedKeys.clear();
            frames.push({ type: "remove", keys, serverTimeMs: emitNowMs });
          }
          if (subscriber.dirtyKeys.size > 0) {
            const upserts: Array<SubagentTelemetryEntry> = [];
            for (const key of subscriber.dirtyKeys) {
              const current = entries.get(key);
              if (current !== undefined && matchesFilter(current, parentThreadId)) {
                const pendingSupersedes = subscriber.pendingSupersedes.get(key);
                subscriber.pendingSupersedes.delete(key);
                if (pendingSupersedes !== undefined && current.supersedes === undefined) {
                  upserts.push({ ...current, supersedes: pendingSupersedes });
                } else {
                  upserts.push(current);
                }
              } else {
                subscriber.pendingSupersedes.delete(key);
              }
            }
            subscriber.dirtyKeys.clear();
            if (upserts.length > 0) {
              frames.push({ type: "upsert", entries: upserts, serverTimeMs: emitNowMs });
            }
          }
          return frames;
        });

        const updates = Stream.fromEffectRepeat(nextBatch).pipe(
          Stream.flatMap(Stream.fromIterable),
        );
        return Stream.concat(Stream.make(initialFrame), updates);
      }),
    );

  const subscribe = (input?: OrchestrationV2SubscribeSubagentTelemetryInput) =>
    subscribeInternal(input?.parentThreadId, false);

  const subscribeBridge = () => subscribeInternal(undefined, true);

  return { notifySubscribers, subscribe, subscribeBridge };
}

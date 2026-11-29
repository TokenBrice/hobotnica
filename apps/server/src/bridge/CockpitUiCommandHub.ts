import type { CockpitUiCommand } from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

interface UiCommandSubscriber {
  readonly id: number;
  readonly windowId: string | undefined;
  readonly connectedAtMs: number;
  lastFocusedAtMs: number;
  focusSeq: number;
  readonly queue: Queue.Queue<CockpitUiCommand>;
}

export interface CockpitUiCommandHubShape {
  /** Ephemeral: delivers to the most recently focused connected window (falling back to most recently connected), with no replay. */
  readonly dispatchDraft: (
    command: Extract<CockpitUiCommand, { type: "insertDraft" }>,
  ) => Effect.Effect<boolean>;
  readonly dispatchFocus: (
    command: Extract<CockpitUiCommand, { type: "focus" }>,
  ) => Effect.Effect<boolean>;
  /** Records window focus recency so subsequent focus commands prefer that window. */
  readonly markWindowFocused: (windowId: string, focusedAtMs?: number) => Effect.Effect<boolean>;
  readonly subscribe: (input?: { readonly windowId?: string }) => Stream.Stream<CockpitUiCommand>;
  readonly subscriberCount: Effect.Effect<number>;
}

export class CockpitUiCommandHub extends Context.Service<
  CockpitUiCommandHub,
  CockpitUiCommandHubShape
>()("hobotnica/bridge/CockpitUiCommandHub") {}

function isMoreRecentlyFocused(
  candidate: UiCommandSubscriber,
  current: UiCommandSubscriber,
): boolean {
  if (candidate.lastFocusedAtMs !== current.lastFocusedAtMs) {
    return candidate.lastFocusedAtMs > current.lastFocusedAtMs;
  }
  if (candidate.focusSeq !== current.focusSeq) {
    return candidate.focusSeq > current.focusSeq;
  }
  if (candidate.connectedAtMs !== current.connectedAtMs) {
    return candidate.connectedAtMs > current.connectedAtMs;
  }
  return candidate.id > current.id;
}

export const make = Effect.sync(() => {
  let nextId = 1;
  let nextFocusSeq = 1;
  const subscribers = new Map<number, UiCommandSubscriber>();

  const dispatch = (command: CockpitUiCommand) =>
    Effect.suspend(() => {
      let target: UiCommandSubscriber | undefined;
      for (const subscriber of subscribers.values()) {
        if (target === undefined || isMoreRecentlyFocused(subscriber, target)) {
          target = subscriber;
        }
      }
      if (target === undefined) {
        return Effect.succeed(false);
      }
      return Queue.offer(target.queue, command);
    });

  const markWindowFocused: CockpitUiCommandHubShape["markWindowFocused"] = (
    windowId,
    focusedAtMs,
  ) =>
    Effect.flatMap(
      focusedAtMs === undefined ? Clock.currentTimeMillis : Effect.succeed(focusedAtMs),
      (nowMs) =>
        Effect.sync(() => {
          let matched = false;
          for (const subscriber of subscribers.values()) {
            if (subscriber.windowId === windowId) {
              subscriber.lastFocusedAtMs = Math.max(nowMs, subscriber.lastFocusedAtMs);
              subscriber.focusSeq = nextFocusSeq++;
              matched = true;
            }
          }
          return matched;
        }),
    );

  const subscribe: CockpitUiCommandHubShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = nextId++;
        const nowMs = yield* Clock.currentTimeMillis;
        const queue = yield* Queue.sliding<CockpitUiCommand>(16);
        const subscriber: UiCommandSubscriber = {
          id,
          windowId: input?.windowId,
          connectedAtMs: nowMs,
          lastFocusedAtMs: nowMs,
          focusSeq: nextFocusSeq++,
          queue,
        };
        subscribers.set(id, subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            subscribers.delete(id);
          }).pipe(Effect.andThen(Queue.shutdown(queue))),
        );
        return Stream.fromQueue(queue);
      }),
    );

  const subscriberCount = Effect.sync(() => subscribers.size);

  return CockpitUiCommandHub.of({
    dispatchFocus: dispatch,
    dispatchDraft: dispatch,
    markWindowFocused,
    subscribe,
    subscriberCount,
  });
});

export const layer: Layer.Layer<CockpitUiCommandHub> = Layer.effect(CockpitUiCommandHub, make);

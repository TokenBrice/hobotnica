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
  readonly ownerConnection: symbol | undefined;
  visible: boolean;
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
    ownerOnly?: boolean,
  ) => Effect.Effect<boolean>;
  readonly markWindowPresence: (
    ownerConnection: symbol,
    input: { readonly windowId: string; readonly visible: boolean; readonly focused: boolean },
  ) => Effect.Effect<boolean>;
  readonly subscribe: (input?: {
    readonly windowId?: string | undefined;
    readonly visible?: boolean | undefined;
    readonly ownerConnection?: symbol | undefined;
  }) => Stream.Stream<CockpitUiCommand>;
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

  const dispatch = (command: CockpitUiCommand, ownerOnly = false) =>
    Effect.suspend(() => {
      let target: UiCommandSubscriber | undefined;
      for (const subscriber of subscribers.values()) {
        if (ownerOnly && (subscriber.ownerConnection === undefined || !subscriber.visible))
          continue;
        if (target === undefined || isMoreRecentlyFocused(subscriber, target)) {
          target = subscriber;
        }
      }
      if (target === undefined) {
        return Effect.succeed(false);
      }
      return Queue.offer(target.queue, command);
    });

  const markWindowPresence = Effect.fn("CockpitUiCommandHub.markWindowPresence")(function* (
    ownerConnection: symbol,
    { windowId, visible, focused }: Parameters<CockpitUiCommandHubShape["markWindowPresence"]>[1],
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    let matched = false;
    for (const subscriber of subscribers.values()) {
      if (subscriber.ownerConnection !== ownerConnection || subscriber.windowId !== windowId)
        continue;
      subscriber.visible = visible;
      if (visible && focused) {
        subscriber.lastFocusedAtMs = nowMs;
        subscriber.focusSeq = nextFocusSeq++;
      }
      matched = true;
    }
    return matched;
  });

  const subscribe: CockpitUiCommandHubShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = nextId++;
        const nowMs = yield* Clock.currentTimeMillis;
        const queue = yield* Queue.sliding<CockpitUiCommand>(16);
        const subscriber: UiCommandSubscriber = {
          id,
          windowId: input?.windowId,
          ownerConnection: input?.ownerConnection,
          visible: input?.visible ?? true,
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
    markWindowPresence,
    subscribe,
    subscriberCount,
  });
});

export const layer: Layer.Layer<CockpitUiCommandHub> = Layer.effect(CockpitUiCommandHub, make);

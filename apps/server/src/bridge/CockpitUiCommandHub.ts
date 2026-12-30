import type { CockpitUiCommand } from "@hobotnica/contracts";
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
  focusSeq: number;
  readonly pending: CockpitUiCommand[];
  readonly wake: Queue.Queue<void>;
  insertions: number;
}

export interface CockpitUiCommandHubShape {
  /** Ephemeral: delivers to the most recently focused connected window (falling back to most recently connected), with no replay. */
  readonly dispatchDraft: (
    command: Extract<CockpitUiCommand, { type: "insertDraft" }>,
  ) => Effect.Effect<boolean>;
  readonly dispatchVoiceState: (
    command: Extract<CockpitUiCommand, { type: "voiceStateChanged" }>,
  ) => Effect.Effect<boolean>;
  readonly dispatchDictation: (
    command: Extract<CockpitUiCommand, { type: "insertDictation" }>,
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
    readonly focused?: boolean | undefined;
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
  if (candidate.focusSeq !== current.focusSeq) {
    return candidate.focusSeq > current.focusSeq;
  }
  return candidate.id > current.id;
}

function enqueue(subscriber: UiCommandSubscriber, command: CockpitUiCommand): boolean {
  const { pending } = subscriber;
  if (command.type === "voiceStateChanged") {
    // Only the latest voice state matters; coalesce even across interleaved focus events.
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (pending[i]?.type === "voiceStateChanged") {
        pending.splice(i, 1);
      }
    }
  } else if (command.type === "focus") {
    // Untargeted dictation uses the focus in effect at its position in the queue;
    // any focus after the last untargeted dictation is superseded by the newer focus.
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const entry = pending[i];
      if (entry?.type === "insertDictation" && entry.targetThreadId === null) break;
      if (entry?.type === "focus") {
        pending.splice(i, 1);
      }
    }
  } else {
    if (subscriber.insertions >= 16) return false;
    subscriber.insertions++;
  }
  pending.push(command);
  Queue.offerUnsafe(subscriber.wake, undefined);
  return true;
}

export const make = Effect.sync(() => {
  let nextId = 1;
  let nextFocusSeq = 1;
  let voiceWindowId: number | undefined;
  const subscribers = new Map<number, UiCommandSubscriber>();

  const dispatch = (command: CockpitUiCommand, ownerOnly = false) =>
    Effect.sync(() => {
      let target: UiCommandSubscriber | undefined;
      for (const subscriber of subscribers.values()) {
        if (ownerOnly && (subscriber.ownerConnection === undefined || !subscriber.visible))
          continue;
        if (target === undefined || isMoreRecentlyFocused(subscriber, target)) {
          target = subscriber;
        }
      }
      if (command.type === "voiceStateChanged") {
        // Focus can move between recording and delivery. Release the old window's controls and pending send.
        const previous = voiceWindowId === undefined ? undefined : subscribers.get(voiceWindowId);
        if (previous && previous !== target) {
          enqueue(previous, {
            type: "voiceStateChanged",
            source: "voice_control",
            phase: "idle",
            captureId: null,
            targetThreadId: null,
          });
        }
        voiceWindowId =
          command.phase === "idle" || command.phase === "error" ? undefined : target?.id;
      }
      if (target === undefined) {
        return false;
      }
      return enqueue(target, command);
    });

  const markWindowPresence = Effect.fn("CockpitUiCommandHub.markWindowPresence")(
    (
      ownerConnection: symbol,
      { windowId, visible, focused }: Parameters<CockpitUiCommandHubShape["markWindowPresence"]>[1],
    ) =>
      Effect.sync(() => {
        let matched = false;
        for (const subscriber of subscribers.values()) {
          if (subscriber.ownerConnection !== ownerConnection || subscriber.windowId !== windowId)
            continue;
          subscriber.visible = visible;
          if (visible && focused) {
            subscriber.focusSeq = nextFocusSeq++;
          }
          matched = true;
        }
        return matched;
      }),
  );

  const subscribe: CockpitUiCommandHubShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = nextId++;
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: UiCommandSubscriber = {
          id,
          windowId: input?.windowId,
          ownerConnection: input?.ownerConnection,
          visible: input?.visible ?? true,
          focusSeq: input?.focused && input.visible !== false ? nextFocusSeq++ : 0,
          wake,
          pending: [],
          insertions: 0,
        };
        subscribers.set(id, subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            subscribers.delete(id);
          }).pipe(Effect.andThen(Queue.shutdown(wake))),
        );
        return Stream.fromQueue(wake).pipe(
          Stream.flatMap(() => {
            subscriber.insertions = 0;
            return Stream.fromArray(subscriber.pending.splice(0));
          }),
        );
      }),
    );

  const subscriberCount = Effect.sync(() => subscribers.size);

  return CockpitUiCommandHub.of({
    dispatchFocus: dispatch,
    dispatchDraft: dispatch,
    dispatchVoiceState: Effect.fn("CockpitUiCommandHub.dispatchVoiceState")((command) =>
      dispatch(command, true),
    ),
    dispatchDictation: Effect.fn("CockpitUiCommandHub.dispatchDictation")(
      (command: Extract<CockpitUiCommand, { type: "insertDictation" }>) => dispatch(command, true),
    ),
    markWindowPresence,
    subscribe,
    subscriberCount,
  });
});

export const layer: Layer.Layer<CockpitUiCommandHub> = Layer.effect(CockpitUiCommandHub, make);

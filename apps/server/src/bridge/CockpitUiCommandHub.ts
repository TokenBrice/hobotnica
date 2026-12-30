import type { CockpitUiCommand, ProjectId, ThreadId } from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type VoiceStateCommand = Extract<CockpitUiCommand, { type: "voiceStateChanged" }>;
type VoiceLevelCommand = Extract<CockpitUiCommand, { type: "voiceLevel" }>;
type DictationCommand = Extract<CockpitUiCommand, { type: "insertDictation" }>;

const MAX_PENDING_INSERTIONS = 16;
const MAX_HELD_DICTATIONS = 8;
const HELD_DICTATION_TTL_MS = Duration.toMillis(Duration.minutes(5));

interface UiCommandSubscriber {
  readonly id: number;
  readonly windowId: string | undefined;
  readonly ownerConnection: symbol | undefined;
  activeThreadId: ThreadId | null;
  activeProjectId: ProjectId | null;
  visible: boolean;
  focusSeq: number;
  readonly pending: CockpitUiCommand[];
  readonly wake: Queue.Queue<void>;
}

/** The owner window that was focused when a capture was requested. */
interface VoiceOwner {
  readonly subscriberId: number;
  readonly windowId: string | undefined;
  readonly focusSeq: number;
}

/** A CLI capture stays with the window that started it; `subscriberId` is undefined once that window is gone. */
interface VoiceCapturePin {
  subscriberId: number | undefined;
  state: VoiceStateCommand;
}

export interface CockpitUiCommandHubShape {
  /** Ephemeral: delivers to the most recently focused connected window (falling back to most recently connected), with no replay. */
  readonly dispatchDraft: (
    command: Extract<CockpitUiCommand, { type: "insertDraft" }>,
  ) => Effect.Effect<boolean>;
  /**
   * Delivers to the owner window pinned to the capture, even while it is hidden. The first state of
   * a capture pins it to `owner`, or else to the window focused at that moment.
   */
  readonly dispatchVoiceState: (
    command: VoiceStateCommand,
    owner?: VoiceOwner | null,
  ) => Effect.Effect<boolean>;
  readonly dispatchVoiceLevel: (command: VoiceLevelCommand) => Effect.Effect<boolean>;
  /** `voice_control` text follows its capture's window and is held while no window can take it. */
  readonly dispatchDictation: (command: DictationCommand) => Effect.Effect<boolean>;
  readonly dispatchFocus: (
    command: Extract<CockpitUiCommand, { type: "focus" }>,
    ownerOnly?: boolean,
  ) => Effect.Effect<boolean>;
  readonly markWindowPresence: (
    ownerConnection: symbol,
    input: {
      readonly windowId: string;
      readonly visible: boolean;
      readonly focused: boolean;
      readonly activeThreadId?: ThreadId | null | undefined;
      readonly activeProjectId?: ProjectId | null | undefined;
    },
  ) => Effect.Effect<boolean>;
  readonly subscribe: (input?: {
    readonly windowId?: string | undefined;
    readonly visible?: boolean | undefined;
    readonly focused?: boolean | undefined;
    readonly ownerConnection?: symbol | undefined;
    readonly activeThreadId?: ThreadId | null | undefined;
    readonly activeProjectId?: ProjectId | null | undefined;
  }) => Stream.Stream<CockpitUiCommand>;
  /** What the most recently focused owner window shows, preferring visible windows. */
  readonly getFocusedOwnerTarget: Effect.Effect<{
    readonly threadId: ThreadId | null;
    readonly projectId: ProjectId | null;
    /** Null while no owner window is connected. */
    readonly owner: VoiceOwner | null;
  }>;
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

const isTerminal = ({ phase }: VoiceStateCommand) => phase === "idle" || phase === "error";

/** The cockpit resolves an untargeted command against the focus in effect at its place in the queue. */
const dependsOnFocus = (command: CockpitUiCommand) =>
  (command.type === "insertDictation" || command.type === "voiceStateChanged") &&
  command.targetThreadId === null;

const isFull = (pending: ReadonlyArray<CockpitUiCommand>, type: CockpitUiCommand["type"]) =>
  pending.filter((entry) => entry.type === type).length >= MAX_PENDING_INSERTIONS;

function enqueue(subscriber: UiCommandSubscriber, command: CockpitUiCommand): boolean {
  const { pending } = subscriber;
  switch (command.type) {
    case "voiceLevel": {
      const previous = pending.findIndex((entry) => entry.type === "voiceLevel");
      if (previous !== -1) pending.splice(previous, 1);
      break;
    }
    case "voiceStateChanged": {
      if (isTerminal(command)) break;
      // Only the latest live state of a capture matters, but never across a capture boundary.
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const entry = pending[i]!;
        if (entry.type === "insertDictation") break;
        if (entry.type === "focus" && dependsOnFocus(command)) break;
        if (entry.type !== "voiceStateChanged") continue;
        if (isTerminal(entry) || entry.captureId !== command.captureId) break;
        pending.splice(i, 1);
      }
      break;
    }
    case "focus":
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const entry = pending[i]!;
        if (dependsOnFocus(entry)) break;
        if (entry.type === "focus") pending.splice(i, 1);
      }
      break;
    case "insertDraft":
    case "insertDictation":
      if (isFull(pending, command.type)) return false;
      break;
  }
  pending.push(command);
  Queue.offerUnsafe(subscriber.wake, undefined);
  return true;
}

export const make = Effect.sync(() => {
  let nextId = 1;
  let nextFocusSeq = 1;
  const subscribers = new Map<number, UiCommandSubscriber>();
  const pins = new Map<string, VoiceCapturePin>();
  let held: Array<{ readonly command: DictationCommand; readonly heldAtMs: number }> = [];

  const mostRecentlyFocused = (eligible: (subscriber: UiCommandSubscriber) => boolean) => {
    let target: UiCommandSubscriber | undefined;
    for (const subscriber of subscribers.values()) {
      if (!eligible(subscriber)) continue;
      if (target === undefined || isMoreRecentlyFocused(subscriber, target)) target = subscriber;
    }
    return target;
  };
  const isOwner = (subscriber: UiCommandSubscriber) => subscriber.ownerConnection !== undefined;
  const isVisibleOwner = (subscriber: UiCommandSubscriber) =>
    isOwner(subscriber) && subscriber.visible;
  const focusedOwner = () => mostRecentlyFocused(isVisibleOwner) ?? mostRecentlyFocused(isOwner);

  const reconnectedWindow = (windowId: string | undefined) =>
    windowId === undefined
      ? undefined
      : mostRecentlyFocused((other) => isOwner(other) && other.windowId === windowId);

  const dispatch = (command: CockpitUiCommand, ownerOnly = false) =>
    Effect.sync(() => {
      const target = mostRecentlyFocused(ownerOnly ? isVisibleOwner : () => true);
      return target !== undefined && enqueue(target, command);
    });

  const hold = (command: DictationCommand, heldAtMs: number) => {
    held = [
      ...held.filter((entry) => heldAtMs - entry.heldAtMs < HELD_DICTATION_TTL_MS),
      { command, heldAtMs },
    ].slice(-MAX_HELD_DICTATIONS);
  };

  /** Hands text and live captures whose window went away to `subscriber`. */
  const adoptOrphans = (subscriber: UiCommandSubscriber, nowMs: number) => {
    const waiting = held;
    held = [];
    for (const entry of waiting) {
      if (nowMs - entry.heldAtMs >= HELD_DICTATION_TTL_MS) continue;
      if (!enqueue(subscriber, entry.command)) held.push(entry);
    }
    for (const pin of pins.values()) {
      if (pin.subscriberId !== undefined) continue;
      pin.subscriberId = subscriber.id;
      enqueue(subscriber, pin.state);
    }
  };

  const release = (subscriber: UiCommandSubscriber, nowMs: number) => {
    subscribers.delete(subscriber.id);
    for (const pin of pins.values()) {
      if (pin.subscriberId === subscriber.id) pin.subscriberId = undefined;
    }
    for (const command of subscriber.pending.splice(0)) {
      if (command.type === "insertDictation" && command.source === "voice_control") {
        hold(command, nowMs);
      }
    }
    // A reconnecting window can subscribe before its previous stream closes.
    const replacement = reconnectedWindow(subscriber.windowId);
    if (replacement) adoptOrphans(replacement, nowMs);
  };

  /** Focus may have moved since the request, so it counts only once the requesting window is gone. */
  const requestedWindow = (owner: VoiceOwner) =>
    subscribers.get(owner.subscriberId) ??
    reconnectedWindow(owner.windowId) ??
    mostRecentlyFocused((other) => isVisibleOwner(other) && other.focusSeq > owner.focusSeq);

  const voiceTarget = (captureId: string | null | undefined, owner?: VoiceOwner | null) => {
    const pin = captureId == null ? undefined : pins.get(captureId);
    if (pin === undefined) return owner ? requestedWindow(owner) : focusedOwner();
    return pin.subscriberId === undefined ? undefined : subscribers.get(pin.subscriberId);
  };

  const dispatchVoiceState = Effect.fn("CockpitUiCommandHub.dispatchVoiceState")(
    (command: VoiceStateCommand, owner?: VoiceOwner | null) =>
      Effect.sync(() => {
        const { captureId } = command;
        const target = voiceTarget(captureId, owner);
        if (captureId !== null) {
          if (isTerminal(command)) pins.delete(captureId);
          else pins.set(captureId, { subscriberId: target?.id, state: command });
        }
        return target !== undefined && enqueue(target, command);
      }),
  );

  const dispatchVoiceLevel = Effect.fn("CockpitUiCommandHub.dispatchVoiceLevel")(
    (command: VoiceLevelCommand) =>
      Effect.sync(() => {
        const id = pins.get(command.captureId)?.subscriberId;
        const target = id === undefined ? undefined : subscribers.get(id);
        return target !== undefined && isOwner(target) && enqueue(target, command);
      }),
  );

  const dispatchDictation = Effect.fn("CockpitUiCommandHub.dispatchDictation")(function* (
    command: DictationCommand,
  ) {
    if (command.source !== "voice_control") return yield* dispatch(command, true);
    const nowMs = yield* Clock.currentTimeMillis;
    const target = voiceTarget(command.captureId);
    if (target) return enqueue(target, command);
    hold(command, nowMs);
    return true;
  });

  const markWindowPresence = Effect.fn("CockpitUiCommandHub.markWindowPresence")(function* (
    ownerConnection: symbol,
    input: Parameters<CockpitUiCommandHubShape["markWindowPresence"]>[1],
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    let matched = false;
    for (const subscriber of subscribers.values()) {
      if (
        subscriber.ownerConnection !== ownerConnection ||
        subscriber.windowId !== input.windowId
      ) {
        continue;
      }
      subscriber.visible = input.visible;
      if (input.activeThreadId !== undefined) subscriber.activeThreadId = input.activeThreadId;
      if (input.activeProjectId !== undefined) subscriber.activeProjectId = input.activeProjectId;
      if (input.visible && input.focused) {
        subscriber.focusSeq = nextFocusSeq++;
        // The pinned window may never come back, so the window now in use takes over.
        adoptOrphans(subscriber, nowMs);
      }
      matched = true;
    }
    return matched;
  });

  const subscribe: CockpitUiCommandHubShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = nextId++;
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: UiCommandSubscriber = {
          id,
          windowId: input?.windowId,
          ownerConnection: input?.ownerConnection,
          activeThreadId: input?.activeThreadId ?? null,
          activeProjectId: input?.activeProjectId ?? null,
          visible: input?.visible ?? true,
          focusSeq: input?.focused && input.visible !== false ? nextFocusSeq++ : 0,
          wake,
          pending: [],
        };
        subscribers.set(id, subscriber);
        yield* Effect.addFinalizer(() =>
          Clock.currentTimeMillis.pipe(
            Effect.map((nowMs) => release(subscriber, nowMs)),
            Effect.andThen(Queue.shutdown(wake)),
          ),
        );
        if (isOwner(subscriber)) adoptOrphans(subscriber, yield* Clock.currentTimeMillis);
        // One at a time, so whatever a slow window has not taken is still pending when it disconnects.
        return Stream.fromEffectRepeat(
          Effect.gen(function* () {
            while (true) {
              const command = subscriber.pending.shift();
              if (command) return command;
              yield* Queue.take(wake);
            }
          }),
        );
      }),
    );

  const getFocusedOwnerTarget = Effect.sync(() => {
    const owner = focusedOwner();
    return {
      threadId: owner?.activeThreadId ?? null,
      projectId: owner?.activeProjectId ?? null,
      owner: owner
        ? { subscriberId: owner.id, windowId: owner.windowId, focusSeq: owner.focusSeq }
        : null,
    };
  });

  const subscriberCount = Effect.sync(() => subscribers.size);

  return CockpitUiCommandHub.of({
    dispatchFocus: dispatch,
    dispatchDraft: dispatch,
    dispatchVoiceState,
    dispatchVoiceLevel,
    dispatchDictation,
    markWindowPresence,
    subscribe,
    getFocusedOwnerTarget,
    subscriberCount,
  });
});

export const layer: Layer.Layer<CockpitUiCommandHub> = Layer.effect(CockpitUiCommandHub, make);

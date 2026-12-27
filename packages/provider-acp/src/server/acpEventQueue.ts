import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

type Event = ProviderAdapter.ProviderAdapterV2Event;
type OutputDelta = Extract<Event, { readonly type: "command_output.delta" }>;

/** Past this, a pending append is sent as one replacement; viewers would be sent the tail anyway. */
const MAX_COALESCED_APPEND_CHARS = 16 * 1024;

interface PendingEvent {
  event: Event;
  /** Set once `event` stands for the whole output so far, which is only built when taken. */
  replacement?: () => string;
}

/** Folds `delta` into the pending one of the same command. False when it needs its own slot. */
function coalesce(pending: PendingEvent, delta: OutputDelta): boolean {
  if (pending.event.type !== "command_output.delta") return false;
  if (delta.replace === true) {
    pending.event = delta;
    delete pending.replacement;
    return true;
  }
  if (delta.snapshot === undefined) return false;
  const chunk = `${pending.event.chunk}${delta.chunk}`;
  if (
    pending.replacement === undefined &&
    pending.event.replace !== true &&
    chunk.length <= MAX_COALESCED_APPEND_CHARS
  ) {
    pending.event = { ...delta, chunk };
    return true;
  }
  const { snapshot, ...target } = delta;
  pending.event = { ...target, chunk: "", replace: true };
  pending.replacement = snapshot;
  return true;
}

/**
 * The session's provider events, in order. Each output delta can rebuild its command's whole
 * output, so a reader that falls behind would hold one copy per chunk. Pending deltas of a command
 * therefore share one slot until a stored update of that command follows them.
 */
export const makeAcpEventQueue = Effect.gen(function* () {
  const queue = yield* Queue.unbounded<PendingEvent>();
  const openDeltas = new Map<string, PendingEvent>();

  const offer = (event: Event): Effect.Effect<void> =>
    Effect.suspend(() => {
      const pending: PendingEvent = { event };
      if (event.type === "command_output.delta") {
        const open = openDeltas.get(event.itemId);
        if (open !== undefined && coalesce(open, event)) return Effect.void;
        openDeltas.set(event.itemId, pending);
      } else if (event.type === "turn_item.updated") {
        openDeltas.delete(event.turnItem.id);
      } else if (event.type === "turn.terminal" || event.type === "output.flushed") {
        openDeltas.clear();
      }
      return Effect.asVoid(Queue.offer(queue, pending));
    });

  const take: Effect.Effect<Event> = Queue.take(queue).pipe(
    Effect.map((pending) => {
      const { event, replacement } = pending;
      if (event.type !== "command_output.delta") return event;
      if (openDeltas.get(event.itemId) === pending) openDeltas.delete(event.itemId);
      return replacement === undefined ? event : { ...event, chunk: replacement() };
    }),
  );

  return { offer, take, size: Queue.size(queue) };
});

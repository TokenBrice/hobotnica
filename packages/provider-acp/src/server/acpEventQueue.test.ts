import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ThreadId, TurnItemId } from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import { makeAcpEventQueue } from "./acpEventQueue.ts";

type Event = ProviderAdapter.ProviderAdapterV2Event;

const driver = ProviderDriverKind.make("acp-test");
const threadId = ThreadId.make("thread:acp-event-queue");

const command = (id: string) => {
  let output = "";
  let snapshots = 0;
  const itemId = TurnItemId.make(id);
  return {
    snapshots: () => snapshots,
    output: () => output,
    print: (chunk: string): Event => {
      output += chunk;
      const text = output;
      return {
        type: "command_output.delta",
        driver,
        threadId,
        itemId,
        chunk,
        snapshot: () => {
          snapshots += 1;
          return text;
        },
      };
    },
    replace: (chunk: string): Event => {
      output = chunk;
      return { type: "command_output.delta", driver, threadId, itemId, chunk, replace: true };
    },
    // Only the item's identity matters to the queue.
    store: (): Event =>
      ({
        type: "turn_item.updated",
        driver,
        turnItem: { id: itemId, type: "command_execution", output },
      }) as unknown as Event,
  };
};

const drain = Effect.fnUntraced(function* (
  queue: Effect.Success<typeof makeAcpEventQueue>,
): Effect.fn.Return<ReadonlyArray<Event>> {
  const events: Array<Event> = [];
  while ((yield* queue.size) > 0) events.push(yield* queue.take);
  return events;
});

const summary = (events: ReadonlyArray<Event>) =>
  events.map((event) =>
    event.type === "command_output.delta"
      ? [event.itemId, event.replace === true ? "replace" : "append", event.chunk]
      : event.type === "turn_item.updated"
        ? [event.turnItem.id, "stored"]
        : [event.type],
  );

it.effect("holds one bounded delta per command however far the reader falls behind", () =>
  Effect.gen(function* () {
    const queue = yield* makeAcpEventQueue;
    const build = command("build");
    for (let index = 0; index < 500; index++) {
      yield* queue.offer(build.print(`${String(index).padStart(4, "0")}${"x".repeat(1019)}\n`));
    }
    assert.equal(yield* queue.size, 1);
    // No copy of the output exists until the reader asks for it.
    assert.equal(build.snapshots(), 0);
    assert.deepEqual(summary(yield* drain(queue)), [["build", "replace", build.output()]]);
    assert.equal(build.snapshots(), 1);
  }),
);

it.effect("keeps each command's deltas in order with its stored updates", () =>
  Effect.gen(function* () {
    const queue = yield* makeAcpEventQueue;
    const build = command("build");
    const serve = command("serve");
    for (const event of [
      build.print("a"),
      serve.print("1"),
      build.print("b"),
      build.store(),
      build.replace("new"),
      build.print("er"),
      serve.print("2"),
      serve.store(),
    ]) {
      yield* queue.offer(event);
    }
    assert.deepEqual(summary(yield* drain(queue)), [
      ["build", "append", "ab"],
      ["serve", "append", "12"],
      ["build", "stored"],
      ["build", "replace", "newer"],
      ["serve", "stored"],
    ]);
    // A delta the reader already took is never extended.
    yield* queue.offer(build.print("!"));
    const first = yield* queue.take;
    yield* queue.offer(build.print("?"));
    assert.deepEqual(summary([first, ...(yield* drain(queue))]), [
      ["build", "append", "!"],
      ["build", "append", "?"],
    ]);
  }),
);

import { assert, it } from "@effect/vitest";
import { CommandId, ProviderSessionId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "./IdAllocator.ts";

const EVENT_UUID_V7 = /^event:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it.effect.each([
  ["default", IdAllocator.layer],
  ["legacy", IdAllocator.layerWithLegacySubagentThreads(new Set(["thread:provider:stored"]))],
] as const)("%s allocator issues monotonic UUIDv7 event IDs across threads", ([, layer]) =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const allocate = ids.allocate.event({
      threadId: ThreadId.make("thread:z"),
      commandId: CommandId.make("command:z"),
      providerSessionId: ProviderSessionId.make("provider-session:z"),
    });
    const first = yield* allocate;
    const second = yield* allocate;
    yield* TestClock.adjust("1 millis");
    const third = yield* ids.allocate.event({ threadId: ThreadId.make("thread:a") });

    assert.match(first, EVENT_UUID_V7);
    assert.match(third, EVENT_UUID_V7);
    assert.isTrue(first < second && second < third);
  }).pipe(Effect.provide(layer)),
);

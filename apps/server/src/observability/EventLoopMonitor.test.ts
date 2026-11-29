import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
  });

  it.effect("reports stalls while disk writes are blocked and keeps a bounded serialized log", () =>
    Effect.gen(function* () {
      const releaseWrite = yield* Deferred.make<void>();
      const writes = yield* Queue.unbounded<string>();
      const dropped: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "event loop stall log dropped lines") {
          dropped.push(message[1]);
        }
      });
      let samples = 0;
      const layer = EventLoopMonitor.layerWith(
        Effect.succeed(
          Effect.sync(() => ({
            ...stalled,
            delayMaxNs: ms(7_000 + samples++),
            activeMs: 10_000,
          })),
        ),
        { filePath: "/logs/stalls.ndjson", maxBytes: 100_000 },
      ).pipe(
        Layer.provide(
          Layer.merge(
            Path.layer,
            FileSystem.layerNoop({
              makeDirectory: () => Effect.void,
              readDirectory: () => Effect.succeed([]),
              writeFile: (_, bytes) =>
                Queue.offer(writes, Buffer.from(bytes).toString("utf8")).pipe(
                  Effect.andThen(Deferred.await(releaseWrite)),
                ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const monitor = yield* EventLoopMonitor.EventLoopMonitor;
        yield* TestClock.adjust("30 seconds");
        assert.equal((yield* monitor.latestNoticeableStall)?.durationMs, 6_001);
        assert.include(yield* Queue.take(writes), '"delayMaxMs":6001');
        for (let i = 2; i <= 19; i += 1) {
          assert.equal((yield* monitor.latestNoticeableStall)?.durationMs, 6_000 + i);
        }
        assert.equal(yield* Queue.size(writes), 0);
        assert.isEmpty(dropped);
        yield* Deferred.succeed(releaseWrite, undefined);
        for (let delay = 6_004; delay <= 6_019; delay += 1) {
          assert.include(yield* Queue.take(writes), `"delayMaxMs":${delay}`);
        }
        assert.deepEqual(dropped, [{ filePath: "/logs/stalls.ndjson", droppedCount: 2 }]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseWrite, undefined)),
        Effect.provide(
          layer.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false }))),
        ),
      );
    }),
  );
});

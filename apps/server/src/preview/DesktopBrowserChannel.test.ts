import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

it.effect("reports desktop browser relay as unavailable and returns safe no-op defaults", () =>
  Effect.gen(function* () {
    const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
    const key = { threadId: "thread-1", tabId: "tab-1" };

    expect(channel.available).toBe(false);
    expect(yield* channel.isAttached(key)).toBe(false);
    expect(yield* channel.awaitAttached(key, "100 millis")).toBe(false);
    expect(channel.isShown(key)).toBe(false);
    expect(yield* channel.awaitShown(key, "100 millis")).toBe(false);
    expect(channel.loadFailure(key)).toBeUndefined();
    expect(Array.from(yield* Stream.runCollect(channel.attached))).toEqual([]);
    expect(Array.from(yield* Stream.runCollect(channel.detached))).toEqual([]);

    yield* channel.turn(key.threadId, true);
    yield* channel.pointer(key, { phase: "click", x: 10, y: 20 });
  }).pipe(Effect.provide(DesktopBrowserChannel.layer)),
);

it.effect("dies clearly if endpoint is requested when no desktop app is attached", () =>
  Effect.gen(function* () {
    const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
    const exit = yield* channel
      .endpoint({ threadId: "thread-1", tabId: "tab-1" })
      .pipe(Effect.scoped, Effect.exit);

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const defect = Cause.squash(exit.cause);
      expect(String(defect)).toContain("No desktop app is attached to this server.");
    }
  }).pipe(Effect.provide(DesktopBrowserChannel.layer)),
);

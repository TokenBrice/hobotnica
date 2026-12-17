import { it, expect } from "@effect/vitest";
import { ThreadId, type CockpitUiCommand } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { make } from "./CockpitUiCommandHub.ts";

it.effect("preserves accepted text and coalesces pending state while the window is blocked", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const release = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const received: CockpitUiCommand[] = [];
    const worker = yield* hub.subscribe({ ownerConnection: Symbol() }).pipe(
      Stream.take(19),
      Stream.runForEach((command) =>
        Effect.gen(function* () {
          received.push(command);
          yield* Deferred.succeed(blocked, undefined);
          yield* Deferred.await(release);
        }),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust(0);
    const threadId = ThreadId.make("target");
    const focus = (issuedAtMs: number) =>
      hub.dispatchFocus({ type: "focus", threadId, issuedAtMs });
    yield* focus(0);
    yield* Deferred.await(blocked);
    const receivedAt = "2026-09-01T00:00:00Z";
    const dictate = (text: string) =>
      hub.dispatchDictation({
        type: "insertDictation",
        source: "external_dictation",
        mode: "append",
        targetThreadId: threadId,
        text,
        receivedAt,
      });
    const draft = () =>
      hub.dispatchDraft({
        type: "insertDraft",
        source: "githobotnica",
        kind: "commit",
        title: "first",
        content: "first",
        candidateThreadIds: [],
        targetThreadId: threadId,
        receivedAt,
        untrustedExternal: false,
      });
    expect(yield* draft()).toBe(true);
    for (let i = 1; i <= 15; i++) {
      expect(yield* dictate(String(i))).toBe(true);
      expect(yield* focus(i)).toBe(true);
      expect(
        yield* hub.dispatchVoiceState({
          type: "voiceStateChanged",
          source: "voice_control",
          phase: "recording",
          captureId: String(i),
          targetThreadId: threadId,
        }),
      ).toBe(true);
    }
    expect(yield* dictate("overflow")).toBe(false);
    expect(yield* draft()).toBe(false);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    expect(received[1]).toMatchObject({ type: "insertDraft", content: "first" });
    expect(received.slice(2, 17)).toMatchObject(
      Array.from({ length: 15 }, (_, i) => ({ text: String(i + 1) })),
    );
    expect(received.slice(-2)).toMatchObject([{ issuedAtMs: 15 }, { captureId: "15" }]);
  }),
);

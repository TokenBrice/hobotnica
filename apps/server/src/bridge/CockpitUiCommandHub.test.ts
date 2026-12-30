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
      Stream.takeUntil(
        (command) => command.type === "voiceStateChanged" && command.captureId === "15",
      ),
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
    const focus = (issuedAtMs: number, target = threadId) =>
      hub.dispatchFocus({ type: "focus", threadId: target, issuedAtMs });
    yield* focus(0);
    yield* Deferred.await(blocked);
    const receivedAt = "2026-09-01T00:00:00Z";
    const dictate = (text: string, targetThreadId: ThreadId | null = threadId) =>
      hub.dispatchDictation({
        type: "insertDictation",
        source: "external_dictation",
        mode: "append",
        targetThreadId,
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
    const first = ThreadId.make("first");
    expect(yield* focus(1, first)).toBe(true);
    expect(yield* dictate("for first", null)).toBe(true);
    for (let i = 2; i <= 15; i++) expect(yield* focus(i)).toBe(true);
    for (let i = 2; i <= 15; i++) expect(yield* dictate(String(i))).toBe(true);
    for (let i = 1; i <= 15; i++) {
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
    expect(received.slice(2)).toMatchObject([
      { type: "focus", threadId: first },
      { type: "insertDictation", targetThreadId: null, text: "for first" },
      { type: "focus", threadId, issuedAtMs: 15 },
      ...Array.from({ length: 14 }, (_, i) => ({ text: String(i + 2) })),
      { type: "voiceStateChanged", captureId: "15" },
    ]);
  }),
);

it.effect("coalesces non-adjacent alternating focus and voiceStateChanged commands", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const release = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const received: CockpitUiCommand[] = [];
    const worker = yield* hub.subscribe({ ownerConnection: Symbol() }).pipe(
      Stream.takeUntil(
        (command) => command.type === "voiceStateChanged" && command.captureId === "200",
      ),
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
    yield* hub.dispatchFocus({ type: "focus", threadId, issuedAtMs: 0 });
    yield* Deferred.await(blocked);

    for (let i = 1; i <= 200; i += 1) {
      yield* hub.dispatchFocus({ type: "focus", threadId, issuedAtMs: i });
      yield* hub.dispatchVoiceState({
        type: "voiceStateChanged",
        source: "voice_control",
        phase: "recording",
        captureId: String(i),
        targetThreadId: threadId,
      });
    }

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    // Initial focus + latest coalesced focus + latest coalesced voiceStateChanged = 3 total.
    expect(received).toHaveLength(3);
    expect(received[1]).toMatchObject({ type: "focus", issuedAtMs: 200 });
    expect(received[2]).toMatchObject({ type: "voiceStateChanged", captureId: "200" });
  }),
);

import { it, expect } from "@effect/vitest";
import { ProjectId, ThreadId, type CockpitUiCommand } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { make, type CockpitUiCommandHubShape } from "./CockpitUiCommandHub.ts";

type VoiceState = Parameters<CockpitUiCommandHubShape["dispatchVoiceState"]>[0];
const target = ThreadId.make("target");
const receivedAt = "2026-09-01T00:00:00Z";
const voiceState = (
  captureId: string,
  phase: VoiceState["phase"],
  extra: Partial<VoiceState> = {},
): VoiceState => ({
  type: "voiceStateChanged",
  source: "voice_control",
  captureId,
  phase,
  targetThreadId: target,
  ...extra,
});
const voiceLevel = (captureId: string, peak: number) =>
  ({ type: "voiceLevel", source: "voice_control", captureId, rms: peak / 2, peak }) as const;
const dictation = (captureId: string, text = captureId) =>
  ({
    type: "insertDictation",
    source: "voice_control",
    mode: "append",
    targetThreadId: target,
    captureId,
    text,
    receivedAt,
  }) as const;
const draft = {
  type: "insertDraft",
  source: "githobotnica",
  kind: "commit",
  title: "draft",
  content: "draft",
  candidateThreadIds: [],
  targetThreadId: target,
  receivedAt,
  untrustedExternal: false,
} as const;
const focus = (threadId: string, issuedAtMs = 0) =>
  ({ type: "focus", threadId: ThreadId.make(threadId), issuedAtMs }) as const;

/** Subscribes a window that takes one command, then stalls until `resume`, so later ones queue up. */
const stalledWindow = Effect.fnUntraced(function* (hub: CockpitUiCommandHubShape) {
  const gate = yield* Deferred.make<void>();
  const blocked = yield* Deferred.make<void>();
  const received = yield* Queue.unbounded<CockpitUiCommand>();
  yield* hub.subscribe({ ownerConnection: Symbol(), focused: true }).pipe(
    Stream.runForEach((command) =>
      Deferred.succeed(blocked, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.andThen(Queue.offer(received, command)),
      ),
    ),
    Effect.forkScoped,
  );
  yield* TestClock.adjust(0);
  yield* hub.dispatchFocus(focus("stall"));
  yield* Deferred.await(blocked);
  return Effect.fnUntraced(function* () {
    yield* Deferred.succeed(gate, undefined);
    yield* TestClock.adjust(0);
    return (yield* Queue.takeAll(received)).slice(1);
  });
});

/** A connected owner window whose commands can be taken, and which can be disconnected. */
const ownerWindow = Effect.fnUntraced(function* (hub: CockpitUiCommandHubShape, windowId: string) {
  const connection = Symbol(windowId);
  const commands = yield* Queue.unbounded<CockpitUiCommand>();
  const fiber = yield* hub.subscribe({ ownerConnection: connection, windowId, focused: true }).pipe(
    Stream.runForEach((command) => Queue.offer(commands, command)),
    Effect.forkScoped,
  );
  yield* TestClock.adjust(0);
  const presence = (visible: boolean, focused: boolean) =>
    hub.markWindowPresence(connection, { windowId, visible, focused });
  return {
    received: TestClock.adjust(0).pipe(Effect.andThen(Queue.clear(commands))),
    disconnect: Fiber.interrupt(fiber),
    hide: presence(false, false),
    focus: presence(true, true),
  };
});

it.effect("preserves accepted text and coalesces pending state while the window is blocked", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const release = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const received: CockpitUiCommand[] = [];
    const worker = yield* hub.subscribe({ ownerConnection: Symbol() }).pipe(
      Stream.takeUntil(
        (command) => command.type === "voiceStateChanged" && command.startedAtMs === 15,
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
    for (let i = 2; i <= 16; i++) expect(yield* dictate(String(i))).toBe(true);
    for (let i = 1; i <= 15; i++) {
      expect(
        yield* hub.dispatchVoiceState({
          type: "voiceStateChanged",
          source: "voice_control",
          phase: "recording",
          captureId: "1",
          startedAtMs: i,
          targetThreadId: threadId,
        }),
      ).toBe(true);
    }
    expect(yield* dictate("overflow")).toBe(false);
    expect(yield* draft()).toBe(true);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    expect(received[1]).toMatchObject({ type: "insertDraft", content: "first" });
    expect(received.slice(2)).toMatchObject([
      { type: "focus", threadId: first },
      { type: "insertDictation", targetThreadId: null, text: "for first" },
      { type: "focus", threadId, issuedAtMs: 15 },
      ...Array.from({ length: 15 }, (_, i) => ({ text: String(i + 2) })),
      { type: "voiceStateChanged", startedAtMs: 15 },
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
        (command) => command.type === "voiceStateChanged" && command.startedAtMs === 200,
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
        captureId: "1",
        startedAtMs: i,
        targetThreadId: threadId,
      });
    }

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(worker);
    // Initial focus + latest coalesced focus + latest coalesced voiceStateChanged = 3 total.
    expect(received).toHaveLength(3);
    expect(received[1]).toMatchObject({ type: "focus", issuedAtMs: 200 });
    expect(received[2]).toMatchObject({ type: "voiceStateChanged", startedAtMs: 200 });
  }),
);

it.effect("coalesces only levels even when a stalled window has a full insertion queue", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const resume = yield* stalledWindow(hub);
    const state = voiceState("1", "recording", { partialText: "hello" });
    yield* hub.dispatchVoiceState(state);
    yield* hub.dispatchVoiceLevel(voiceLevel("1", 0.1));
    yield* hub.dispatchFocus(focus("next"));
    yield* hub.dispatchDraft(draft);
    const text = Array.from({ length: 16 }, (_, i) => dictation("1", String(i)));
    for (const command of text) expect(yield* hub.dispatchDictation(command)).toBe(true);
    expect(yield* hub.dispatchVoiceLevel(voiceLevel("1", 0.7))).toBe(true);
    expect(yield* hub.dispatchVoiceLevel(voiceLevel("1", 1))).toBe(true);
    expect(yield* resume()).toEqual([state, focus("next"), draft, ...text, voiceLevel("1", 1)]);
  }).pipe(Effect.scoped),
);

it.effect("only sends levels to a connected pinned owner and never replays them", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const first = yield* ownerWindow(hub, "first");
    const level = voiceLevel("1", 1);
    const state = voiceState("1", "recording");
    expect(yield* hub.dispatchVoiceLevel(level)).toBe(false);
    yield* hub.dispatchVoiceState(state);
    const second = yield* ownerWindow(hub, "second");
    expect(yield* hub.dispatchVoiceLevel(level)).toBe(true);
    expect(yield* first.received).toEqual([state, level]);
    yield* first.disconnect;
    expect(yield* hub.dispatchVoiceLevel(level)).toBe(false);
    expect(yield* second.received).toEqual([]);
    yield* second.focus;
    expect(yield* second.received).toEqual([state]);
    yield* hub.dispatchVoiceState(voiceState("1", "idle"));
    expect(yield* hub.dispatchVoiceLevel(level)).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("never coalesces voice state across a capture boundary", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const resume = yield* stalledWindow(hub);
    yield* hub.dispatchVoiceState(voiceState("1", "recording", { partialText: "a" }));
    yield* hub.dispatchVoiceState(voiceState("1", "recording", { partialText: "a b" }));
    yield* hub.dispatchVoiceState(voiceState("1", "transcribing"));
    yield* hub.dispatchVoiceState(voiceState("2", "recording", { partialText: "c" }));
    yield* hub.dispatchVoiceState(voiceState("1", "cleaning"));
    yield* hub.dispatchDictation(dictation("1"));
    yield* hub.dispatchVoiceState(voiceState("1", "idle"));
    yield* hub.dispatchVoiceState(voiceState("2", "recording", { partialText: "c d" }));
    yield* hub.dispatchVoiceState(voiceState("2", "recording", { partialText: "c d e" }));
    yield* hub.dispatchVoiceState(voiceState("2", "error"));
    expect(yield* resume()).toMatchObject([
      { captureId: "1", phase: "transcribing" },
      { captureId: "2", partialText: "c" },
      { captureId: "1", phase: "cleaning" },
      { type: "insertDictation", captureId: "1" },
      { captureId: "1", phase: "idle" },
      { captureId: "2", partialText: "c d e" },
      { captureId: "2", phase: "error" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("keeps untargeted voice state in order with the focus it depends on", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const resume = yield* stalledWindow(hub);
    const untargeted = { targetThreadId: null };
    yield* hub.dispatchFocus(focus("a"));
    yield* hub.dispatchVoiceState(voiceState("1", "recording", untargeted));
    yield* hub.dispatchFocus(focus("b"));
    yield* hub.dispatchFocus(focus("c"));
    yield* hub.dispatchVoiceState(voiceState("1", "transcribing", untargeted));
    expect(yield* resume()).toMatchObject([
      { type: "focus", threadId: "a" },
      { phase: "recording" },
      { type: "focus", threadId: "c" },
      { phase: "transcribing" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("caps drafts and dictation separately", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const resume = yield* stalledWindow(hub);
    for (let i = 0; i < 16; i++) expect(yield* hub.dispatchDraft(draft)).toBe(true);
    expect(yield* hub.dispatchDraft(draft)).toBe(false);
    for (let i = 0; i < 16; i++) {
      expect(yield* hub.dispatchDictation(dictation(String(i)))).toBe(true);
    }
    expect(yield* hub.dispatchDictation(dictation("overflow"))).toBe(false);
    expect(yield* resume()).toHaveLength(32);
  }).pipe(Effect.scoped),
);

it.effect("keeps a capture in the window that started it after that window is hidden", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const first = yield* ownerWindow(hub, "first");
    yield* hub.dispatchVoiceState(voiceState("1", "recording"));
    const second = yield* ownerWindow(hub, "second");
    yield* first.hide;
    expect(yield* first.received).toMatchObject([{ phase: "recording" }]);

    // Other dictation still needs a visible window.
    yield* hub.dispatchDictation({ ...dictation("x"), source: "external_dictation" });
    yield* hub.dispatchVoiceState(voiceState("1", "transcribing"));
    yield* hub.dispatchDictation(dictation("1"));
    yield* hub.dispatchVoiceState(voiceState("1", "idle"));
    expect(yield* first.received).toMatchObject([
      { phase: "transcribing" },
      { type: "insertDictation", captureId: "1" },
      { phase: "idle" },
    ]);
    expect(yield* second.received).toMatchObject([{ source: "external_dictation" }]);

    // The terminal state released the pin, so the next capture follows focus again.
    yield* hub.dispatchVoiceState(voiceState("2", "recording"));
    expect(yield* first.received).toEqual([]);
    expect(yield* second.received).toMatchObject([{ captureId: "2" }]);
    // With every window hidden the capture still has somewhere to go.
    yield* second.hide;
    expect(yield* hub.dispatchVoiceState(voiceState("3", "recording"))).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("replays held dictation and live state once an owner window subscribes", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const first = yield* ownerWindow(hub, "first");
    yield* hub.dispatchVoiceState(voiceState("1", "recording"));
    yield* hub.dispatchVoiceState(voiceState("2", "recording"));
    yield* first.disconnect;
    yield* hub.dispatchDictation(dictation("1"));
    yield* hub.dispatchVoiceState(voiceState("1", "idle"));
    expect(yield* hub.dispatchVoiceState(voiceState("2", "transcribing"))).toBe(false);

    const guest = yield* hub.subscribe({ focused: true }).pipe(Stream.toQueue({ capacity: 4 }));
    yield* TestClock.adjust(0);
    const reconnected = yield* ownerWindow(hub, "first");
    expect(yield* reconnected.received).toMatchObject([
      { type: "insertDictation", captureId: "1" },
      { captureId: "2", phase: "transcribing" },
    ]);
    expect(yield* Queue.size(guest)).toBe(0);
    yield* hub.dispatchVoiceState(voiceState("2", "idle"));
    expect(yield* reconnected.received).toMatchObject([{ captureId: "2", phase: "idle" }]);
    const later = yield* ownerWindow(hub, "later");
    expect(yield* later.received).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("hands an abandoned capture to the next owner window that gains focus", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const other = yield* ownerWindow(hub, "other");
    const pinned = yield* ownerWindow(hub, "pinned");
    yield* hub.dispatchVoiceState(voiceState("1", "recording"));
    yield* pinned.disconnect;
    yield* hub.dispatchDictation(dictation("1"));
    yield* other.hide;
    expect(yield* other.received).toEqual([]);
    yield* other.focus;
    expect(yield* other.received).toMatchObject([
      { type: "insertDictation", captureId: "1" },
      { captureId: "1", phase: "recording" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("holds text a slow window had not taken when it disconnected", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    yield* hub.dispatchVoiceState(voiceState("live", "recording"));
    for (const id of ["1", "2", "3"]) yield* hub.dispatchDictation(dictation(id));
    // Everything is pending before the first pull, and the window stalls on the first command.
    const taken = yield* Queue.unbounded<CockpitUiCommand>();
    const slow = yield* hub.subscribe({ ownerConnection: Symbol(), windowId: "a" }).pipe(
      Stream.runForEach((command) => Effect.andThen(Queue.offer(taken, command), Effect.never)),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(taken)).toMatchObject({ text: "1" });
    yield* Fiber.interrupt(slow);
    expect(yield* Queue.size(taken)).toBe(0);
    expect(yield* (yield* ownerWindow(hub, "a")).received).toMatchObject([
      { type: "insertDictation", text: "2" },
      { type: "insertDictation", text: "3" },
      { captureId: "live", phase: "recording" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pins a capture to the window that was focused when it was requested", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const first = yield* ownerWindow(hub, "first");
    const { owner } = yield* hub.getFocusedOwnerTarget;
    const second = yield* ownerWindow(hub, "second");
    yield* hub.dispatchVoiceState(voiceState("1", "recording"), owner);
    yield* hub.dispatchDictation(dictation("1"));
    expect(yield* first.received).toMatchObject([{ phase: "recording" }, { text: "1" }]);

    // The same window can reconnect before the microphone is ready.
    yield* first.disconnect;
    const reconnected = yield* ownerWindow(hub, "first");
    yield* reconnected.received;
    yield* second.focus;
    yield* hub.dispatchVoiceState(voiceState("2", "recording"), owner);
    expect(yield* reconnected.received).toMatchObject([{ captureId: "2" }]);
    expect(yield* second.received).toEqual([]);

    // Once it is gone, the window focused since then takes over.
    yield* reconnected.disconnect;
    yield* hub.dispatchVoiceState(voiceState("3", "recording"), owner);
    expect(yield* second.received).toMatchObject([{ captureId: "3" }]);
  }).pipe(Effect.scoped),
);

it.effect("bounds held dictation to the newest eight entries for five minutes", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    yield* hub.dispatchDictation(dictation("expired"));
    yield* TestClock.adjust("1 minute");
    yield* hub.dispatchDictation(dictation("kept"));
    yield* TestClock.adjust("4 minutes");
    expect(yield* (yield* ownerWindow(hub, "a")).received).toMatchObject([{ text: "kept" }]);
  }).pipe(Effect.scoped),
);

it.effect("drops the oldest held dictation beyond the cap", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    for (let i = 1; i <= 10; i++) yield* hub.dispatchDictation(dictation(String(i)));
    const received = yield* (yield* ownerWindow(hub, "a")).received;
    expect(received).toMatchObject(Array.from({ length: 8 }, (_, i) => ({ text: String(i + 3) })));
  }).pipe(Effect.scoped),
);

it.effect("reports what the most recently focused owner window shows", () =>
  Effect.gen(function* () {
    const hub = yield* make;
    const none = { threadId: null, projectId: null, owner: null };
    expect(yield* hub.getFocusedOwnerTarget).toEqual(none);
    const open = (input: Parameters<typeof hub.subscribe>[0]) =>
      hub
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.forkScoped, Effect.tap(TestClock.adjust(0)));
    yield* open({ windowId: "guest", focused: true, activeThreadId: ThreadId.make("guest") });
    expect(yield* hub.getFocusedOwnerTarget).toEqual(none);
    const owner = Symbol();
    const projectId = ProjectId.make("project");
    yield* open({
      ownerConnection: owner,
      windowId: "a",
      focused: true,
      activeThreadId: target,
      activeProjectId: projectId,
    });
    yield* open({ ownerConnection: owner, windowId: "b", activeThreadId: ThreadId.make("b") });
    expect(yield* hub.getFocusedOwnerTarget).toEqual({
      threadId: "target",
      projectId: "project",
      owner: expect.objectContaining({ windowId: "a" }),
    });
    const hidden = { visible: false, focused: false };
    yield* hub.markWindowPresence(owner, { windowId: "a", ...hidden });
    expect(yield* hub.getFocusedOwnerTarget).toMatchObject({ threadId: "b" });
    yield* hub.markWindowPresence(owner, { windowId: "b", ...hidden });
    // With every window hidden, the last focused one still answers with what it last reported.
    expect(yield* hub.getFocusedOwnerTarget).toMatchObject({ threadId: "target" });
    yield* hub.markWindowPresence(owner, { windowId: "a", ...hidden, activeThreadId: null });
    expect(yield* hub.getFocusedOwnerTarget).toEqual({
      threadId: null,
      projectId: "project",
      owner: expect.objectContaining({ windowId: "a" }),
    });
  }).pipe(Effect.scoped),
);

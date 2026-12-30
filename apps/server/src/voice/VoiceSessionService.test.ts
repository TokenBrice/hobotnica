import { it, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import { CockpitUiCommandHub, layer as hubLayer } from "../bridge/CockpitUiCommandHub.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import type { TranscriptCleanupInput } from "@hobotnica/provider-core/server/textGeneration";
import {
  VoiceCaptureError,
  VoiceTranscriptionError,
  type VoiceCaptureSessionEvent,
  type VoiceSettingsPatch,
  type VoiceFinalPassSettings,
  type OrchestrationV2AppThread,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings as ContractServerSettings,
  ProjectId,
  ThreadId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import { CurrentLogAnnotations } from "effect/References";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeRecorder } from "./VoiceCapture.testkit.ts";
import * as VoiceCapture from "./VoiceCapture.ts";
import * as VoiceSessionService from "./VoiceSessionService.ts";
import * as VoiceTranscription from "./VoiceTranscription.ts";

const setup = Effect.fn("VoiceTest.session")(function* (
  enabled = true,
  status = 200,
  options: {
    voice?: VoiceSettingsPatch;
    serverSettings?: Partial<
      Pick<
        ContractServerSettings,
        | "teamRosters"
        | "favorites"
        | "providerModelPreferences"
        | "defaultModelSelection"
        | "fallbackModelSelection"
        | "projectSettingsOverrides"
      >
    >;
    providers?: ReadonlyArray<ServerProvider>;
    clean?: TextGeneration["Service"]["cleanTranscript"];
    branch?: string | null;
    transcribe?: VoiceTranscription.VoiceTranscription["Service"]["transcribe"];
    streamTranscribe?: VoiceTranscription.VoiceTranscription["Service"]["streamTranscribe"];
    text?: string;
    capture?: Layer.Layer<VoiceCapture.VoiceCapture>;
  } = {},
) {
  const recorder = yield* makeRecorder();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ text: options.text ?? " Hello " }, { status }),
      );
    }),
  );
  const speech = Context.get(
    yield* Layer.build(
      VoiceTranscription.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
    VoiceTranscription.VoiceTranscription,
  );
  const calls: TranscriptCleanupInput[] = [];
  const entered = yield* Deferred.make<void>();
  const projectId = ProjectId.make("project");
  const settings = yield* Effect.service(ServerSettings.ServerSettingsService).pipe(
    Effect.provide(
      ServerSettings.layerTest({
        ...options.serverSettings,
        voice: {
          enabled,
          deviceId: "mic",
          language: "sr",
          local: { baseUrl: "http://localhost:8888", model: "whisper" },
          ...options.voice,
        },
      }),
    ),
  );
  const changes = yield* Queue.unbounded<Effect.Success<typeof settings.getSettings>>();
  const context = yield* Layer.build(
    VoiceSessionService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          options.capture ?? recorder.layer,
          hubLayer,
          Layer.mock(ProjectionStoreV2)({
            findThread: (id) =>
              Effect.succeed(
                id === "target"
                  ? ({
                      id,
                      projectId,
                      branch: options.branch ?? null,
                      deletedAt: null,
                      archivedAt: null,
                    } as OrchestrationV2AppThread)
                  : null,
              ),
          }),
          Layer.mock(ProjectService)({
            getShell: (id) =>
              Effect.succeedSome({
                id,
                title: "test",
                workspaceRoot: "/repo",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "",
                updatedAt: "",
                voiceDictionary: [{ term: "Хоботница", aliases: ["hello"] }],
              }),
          }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed(options.providers ?? []),
          }),
          Layer.mock(TextGeneration)({
            cleanTranscript: (input) =>
              Effect.gen(function* () {
                calls.push(input);
                yield* Deferred.succeed(entered, undefined);
                return yield* (
                  options.clean?.(input) ?? Effect.succeed({ text: input.transcript + "!" })
                );
              }),
          }),
          Layer.succeed(VoiceTranscription.VoiceTranscription, {
            ...speech,
            transcribe: options.transcribe ?? speech.transcribe,
            streamTranscribe: options.streamTranscribe ?? speech.streamTranscribe,
          }),
          Layer.succeed(ServerSettings.ServerSettingsService, {
            ...settings,
            subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
          }),
        ),
      ),
    ),
  );
  const session = Context.get(context, VoiceSessionService.VoiceSessionService);
  const hub = Context.get(context, CockpitUiCommandHub);
  const owner = Symbol();
  const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
  const stream = session
    .captureSession(owner, { deviceId: null, draftContext: "context" })
    .pipe(Stream.tap((event) => Queue.offer(events, event)));
  const update = (voice: VoiceSettingsPatch) =>
    settings.updateSettings({ voice }).pipe(Effect.flatMap((value) => Queue.offer(changes, value)));
  return {
    ...recorder,
    disable: update({ enabled: false }),
    update,
    session,
    calls,
    hub,
    entered: Deferred.await(entered),
    owner,
    stream,
    requests,
    next: Queue.take(events),
  };
});

/**
 * A microphone that can record repeatedly. `holdRelease` keeps it busy after a stop, as a slow
 * recorder does. With `startGate`, each start offers to `starting` and then waits for the gate.
 */
const makeMicrophone = Effect.fn("VoiceTest.microphone")(function* (
  startGate?: Deferred.Deferred<void>,
) {
  const starting = yield* Queue.unbounded<void>();
  const released = yield* Deferred.make<void>();
  const started: string[] = [];
  let holdRelease = false;
  let active: {
    readonly owner: symbol;
    readonly captureId: string;
    readonly finish: Deferred.Deferred<boolean>;
  } | null = null;
  const finish = (recorded: boolean) => (owner: symbol, captureId?: string) =>
    Effect.suspend(() =>
      active?.owner === owner && (captureId === undefined || captureId === active.captureId)
        ? Deferred.succeed(active.finish, recorded)
        : Effect.succeed(false),
    );
  const layer = Layer.mock(VoiceCapture.VoiceCapture)({
    startCapture: ({ ownerConnection }) =>
      Effect.gen(function* () {
        if (active) return yield* new VoiceCaptureError({ code: "busy", detail: "busy" });
        if (startGate) {
          yield* Queue.offer(starting, undefined);
          yield* Deferred.await(startGate);
        }
        const slot = {
          owner: ownerConnection,
          captureId: String(started.length + 1),
          finish: yield* Deferred.make<boolean>(),
        };
        active = slot;
        started.push(slot.captureId);
        const worker = yield* Deferred.await(slot.finish).pipe(
          Effect.tap(() => (holdRelease ? Deferred.await(released) : Effect.void)),
          Effect.ensuring(
            Effect.sync(() => {
              active = null;
            }),
          ),
          Effect.map((recorded) =>
            recorded
              ? { wavBytes: new Uint8Array(44), durationMs: 10, truncatedByCap: false }
              : null,
          ),
          // An interrupt before the first step would skip the cleanup above.
          Effect.forkScoped({ startImmediately: true }),
        );
        const closed = Stream.fromEffect(Fiber.await(worker)).pipe(Stream.drain);
        return {
          captureId: slot.captureId,
          startedAtMs: 0,
          levels: closed,
          pcmChunks: closed,
          result: Fiber.join(worker),
        };
      }),
    stopCapture: (owner, id) => Effect.map(finish(true)(owner, id), (stopping) => ({ stopping })),
    cancelCapture: (owner, id) =>
      Effect.map(finish(false)(owner, id), (cancelled) => ({ cancelled })),
  });
  return {
    layer,
    started,
    starting: Queue.take(starting),
    holdRelease: Effect.sync(() => {
      holdRelease = true;
    }),
    release: Deferred.succeed(released, undefined),
  };
});

it.effect("emits ready, level, transcribing and raw text on stop", () =>
  Effect.gen(function* () {
    const { session, owner, stream, requests, write, next, commands } = yield* setup();
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const ready = yield* next;
    expect(ready).toMatchObject({ type: "ready", maxDurationMs: 300000 });
    expect(commands[0]?.args).not.toContain("--target");
    yield* write(Uint8Array.of(0, 128));
    expect(yield* next).toMatchObject({ type: "level", peak: 1 });
    yield* session.stopCapture(owner);
    const events = yield* Fiber.join(worker);
    expect(events.map((event) => event.type)).toEqual([
      "ready",
      "level",
      "transcribing",
      "completed",
    ]);
    expect(events.every((event) => event.captureId === ready.captureId)).toBe(true);
    expect(events.at(-2)).toMatchObject({ type: "transcribing", transport: "batch" });
    expect(events.at(-1)).toMatchObject({
      transport: "batch",
      text: "Hello",
      rawText: "Hello",
      cleaned: false,
      truncatedByCap: false,
    });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.url).toBe("http://localhost:8888/v1/audio/transcriptions");
    if (request.body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
    expect(request.body.formData.get("model")).toBe("whisper");
    expect(request.body.formData.get("language")).toBe("sr");
    expect(request.body.formData.get("prompt")).toBeNull();
  }),
);

it.effect("cancels without uploading any audio", () =>
  Effect.gen(function* () {
    const { session, owner, stream, requests, next } = yield* setup();
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const ready = yield* next;
    yield* session.cancelCapture(owner);
    expect(yield* Fiber.join(worker)).toEqual([
      ready,
      { type: "cancelled", captureId: ready.captureId },
    ]);
    expect(requests).toEqual([]);
  }),
);

it.effect("disabling voice discards a live recording and emits cancellation", () =>
  Effect.gen(function* () {
    const { session, disable, stream, requests, signals, next, write } = yield* setup();
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const ready = yield* next;
    yield* write(Uint8Array.of(0, 128));
    expect((yield* next).type).toBe("level");
    yield* disable;
    const events = yield* Fiber.join(worker);
    expect(events.filter(({ type }) => type !== "level")).toEqual([
      ready,
      { type: "cancelled", captureId: ready.captureId },
    ]);
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect((yield* session.getStatus).activeCaptureId).toBeNull();
    expect(requests).toEqual([]);
  }),
);

it.effect("disabling voice releases the CLI recorder and clears its cockpit controls", () =>
  Effect.gen(function* () {
    const { session, disable, hub, requests, signals } = yield* setup();
    const queue = yield* hub
      .subscribe({ ownerConnection: Symbol() })
      .pipe(Stream.toQueue({ capacity: 4 }));
    yield* session.control({ action: "start" });
    expect(yield* Queue.take(queue)).toMatchObject({ phase: "recording" });
    yield* disable;
    expect(yield* Queue.take(queue)).toMatchObject({ phase: "idle" });
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect(requests).toEqual([]);
  }),
);

it.effect("disconnecting after ready tears down the recording", () =>
  Effect.gen(function* () {
    const { session, stream, requests, signals } = yield* setup();
    yield* Stream.runHead(stream);
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect((yield* session.getStatus).activeCaptureId).toBeNull();
    expect(requests).toEqual([]);
  }),
);

it.effect("rejects disabled voice before recording", () =>
  Effect.gen(function* () {
    const { stream, commands, requests } = yield* setup(false);
    expect((yield* Effect.flip(Stream.runDrain(stream))).code).toBe("voice_disabled");
    expect(commands).toEqual([]);
    expect(requests).toEqual([]);
  }),
);

it.effect("ends with an error event on transcription failure", () =>
  Effect.gen(function* () {
    const { session, stream, owner, next } = yield* setup(true, 500);
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const ready = yield* next;
    yield* session.stopCapture(owner);
    const events = yield* Fiber.join(worker);
    expect(events.map((event) => event.type)).toEqual(["ready", "transcribing", "error"]);
    expect(events.at(-1)).toMatchObject({ code: "http_error", captureId: ready.captureId });
  }),
);

it.effect("probes saved and unsaved endpoints while capture is disabled", () =>
  Effect.gen(function* () {
    const { session, requests } = yield* setup(false);
    expect((yield* session.testEndpoint({})).ok).toBe(true);
    expect((yield* session.testEndpoint({ baseUrl: "http://[::1]:9000" })).ok).toBe(true);
    expect(requests.map((request) => request.url)).toEqual([
      "http://localhost:8888/v1/models",
      "http://[::1]:9000/v1/models",
    ]);
  }),
);

/** Collects every log call as its argument list. */
const captureLogs = () => {
  const messages: unknown[] = [];
  const layer = Logger.layer([
    Logger.make(({ message }) => {
      messages.push(message);
    }),
  ]);
  const named = (name: string) =>
    messages.filter((message) => Array.isArray(message) && message[0] === name);
  return { messages, layer, named };
};

const cleanup = {
  enabled: true,
  consentedAt: "2026-09-01T00:00:00Z",
  correctionCue: "исправка",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "pinned" },
};

it.effect.each(["stop", "cancel", "duration cap"] as const)(
  "tests the microphone with voice disabled until %s, without dictation or telemetry",
  (end) => {
    const logs = captureLogs();
    return Effect.gen(function* () {
      let streamed = false;
      const { session, owner, write, requests, calls } = yield* setup(false, 200, {
        voice: { cleanup },
        streamTranscribe: () => {
          streamed = true;
          return Stream.empty;
        },
      });
      const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
      const worker = yield* session.captureSession(owner, { mode: "test_mic" }).pipe(
        Stream.tap((event) => Queue.offer(events, event)),
        Stream.runCollect,
        Effect.forkChild,
      );
      const ready = yield* Queue.take(events);
      expect(ready).toMatchObject({ type: "ready", maxDurationMs: 15_000 });
      yield* write(Uint8Array.of(0, 128));
      const level = yield* Queue.take(events);
      expect(level).toMatchObject({ type: "level", peak: 1 });
      if (end === "stop") expect(yield* session.stopCapture(owner)).toEqual({ stopping: true });
      else if (end === "cancel")
        expect(yield* session.cancelCapture(owner)).toEqual({ cancelled: true });
      else {
        yield* TestClock.adjust(14_999);
        expect((yield* session.getStatus).activeCaptureId).toBe(ready.captureId);
        yield* TestClock.adjust(1);
      }
      expect(yield* Fiber.join(worker)).toEqual([
        ready,
        level,
        { type: "cancelled", captureId: ready.captureId },
      ]);
      expect((yield* session.getStatus).activeCaptureId).toBeNull();
      expect(streamed).toBe(false);
      expect(requests).toEqual([]);
      expect(calls).toEqual([]);
      expect(logs.named("voice.capture.settled")).toEqual([]);
    }).pipe(Effect.provide(logs.layer));
  },
);

it.effect.each(["disable", "cancel"] as const)(
  "stops pending cleanup on %s after the raw text was delivered",
  (action) => {
    const logs = captureLogs();
    return Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const { stream, owner, session, next, entered, disable } = yield* setup(true, 200, {
        voice: { cleanup },
        clean: () =>
          Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      const { captureId } = yield* next;
      yield* session.stopCapture(owner);
      yield* entered;
      yield* action === "disable" ? disable : session.cancelCapture(owner, captureId!);
      expect((yield* Fiber.join(worker)).slice(-3)).toMatchObject([
        { type: "completed", text: "Hello", cleanupPending: true },
        { type: "cleaning" },
        { type: "cancelled", captureId },
      ]);
      expect(yield* Deferred.isDone(interrupted)).toBe(true);
      expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
      expect(logs.named("voice.capture.settled")).toMatchObject([
        [expect.anything(), { outcome: "completed", cleanupOutcome: "skipped", finalChars: 5 }],
      ]);
    }).pipe(Effect.provide(logs.layer));
  },
);

it.effect("delivers raw text before cleanup ends and respells the cleaned text", () =>
  Effect.gen(function* () {
    const result = yield* Deferred.make<{ text: string }>();
    const { stream, owner, session, next, entered, calls } = yield* setup(true, 200, {
      voice: { cleanup, customWords: [{ term: "Ћао", aliases: ["hello"] }] },
      clean: () => Deferred.await(result),
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const { captureId } = yield* next;
    yield* session.stopCapture(owner);
    expect((yield* next).type).toBe("transcribing");
    expect(yield* next).toMatchObject({
      type: "completed",
      captureId,
      text: "Ћао",
      rawText: "Ћао",
      cleaned: false,
      cleanupPending: true,
    });
    expect(yield* next).toEqual({ type: "cleaning", captureId, rawText: "Ћао" });
    yield* entered;
    expect(calls).toMatchObject([{ responseTimeout: "18 seconds", contextHints: [] }]);
    yield* Deferred.succeed(result, { text: " Hello,\u202e world. " });
    expect((yield* Fiber.join(worker)).at(-1)).toEqual({
      type: "cleanupApplied",
      captureId,
      text: "Ћао, world.",
      rawText: "Ћао",
    });
  }),
);

it.effect.each([
  ["skip", "skipped"],
  ["timeout", "timeout"],
  ["provider timeout", "timeout"],
  ["failure", "failed"],
  ["empty", "empty"],
  ["respelled", "unchanged"],
] as const)("keeps the raw text after cleanup %s", ([scenario, reason]) => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const { stream, owner, session, next, entered } = yield* setup(true, 200, {
      voice: { cleanup, customWords: [{ term: "Ћао", aliases: ["hello"] }] },
      clean: () => {
        if (scenario === "empty") return Effect.succeed({ text: " " });
        if (scenario === "respelled") return Effect.succeed({ text: "hello" });
        if (scenario === "provider timeout") {
          return Effect.fail(
            new TextGenerationError({
              operation: "cleanTranscript",
              detail: "Timed out after 18 seconds.",
            }),
          );
        }
        return scenario === "failure"
          ? Effect.fail(
              new TextGenerationError({ operation: "cleanTranscript", detail: "Ћао failed" }),
            )
          : Effect.never;
      },
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const { captureId } = yield* next;
    yield* session.stopCapture(owner);
    expect((yield* next).type).toBe("transcribing");
    expect(yield* next).toMatchObject({ type: "completed", text: "Ћао", cleanupPending: true });
    expect(yield* next).toMatchObject({ type: "cleaning", rawText: "Ћао" });
    yield* entered;
    if (scenario === "skip") {
      expect(yield* session.skipCleanup(Symbol(), captureId!)).toEqual({ skipped: false });
      expect(yield* session.skipCleanup(owner, "wrong")).toEqual({ skipped: false });
      expect(yield* session.skipCleanup(owner, captureId!)).toEqual({ skipped: true });
    }
    if (scenario === "timeout") yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(worker)).at(-1)).toEqual({
      type: "cleanupFailed",
      captureId,
      reason,
    });
    expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
    expect(logs.named("voice.cleanup.failed")).toEqual(
      reason === "failed" || reason === "timeout"
        ? [["voice.cleanup.failed", { captureId, outcome: reason }]]
        : [],
    );
    expect(logs.named("voice.capture.settled")).toMatchObject([
      [
        expect.anything(),
        { cleanupOutcome: reason, finalChars: 3, cleanupMs: scenario === "timeout" ? 20_000 : 0 },
      ],
    ]);
    expect(JSON.stringify(logs.messages)).not.toMatch(/Ћао|context/);
  }).pipe(Effect.provide(logs.layer));
});

// Each run lets the cleanup advance one more scheduler turn before the skip or cancel arrives.
// At -1 the reply arrives right after the acknowledgement instead.
it.effect.each(
  (["skip", "cancel", "cli cancel"] as const).flatMap((action) =>
    Array.from({ length: 16 }, (_, index) => [action, index - 1] as const),
  ),
)("never applies cleanup after an acknowledged %s, %i turns after the reply", ([action, turns]) =>
  Effect.gen(function* () {
    const reply = yield* Deferred.make<{ text: string }>();
    const { session, hub, stream, owner, entered } = yield* setup(true, 200, {
      voice: { cleanup },
      clean: () => Deferred.await(reply),
    });
    const queue = yield* hub
      .subscribe({ ownerConnection: Symbol(), focused: true })
      .pipe(Stream.toQueue({ capacity: 32 }));
    const events: VoiceCaptureSessionEvent[] = [];
    const ready = yield* Deferred.make<void>();
    const worker = yield* stream.pipe(
      Stream.runForEach((event) => {
        events.push(event);
        return event.type === "ready" ? Deferred.succeed(ready, undefined) : Effect.void;
      }),
      Effect.when(Effect.succeed(action !== "cli cancel")),
      Effect.forkChild,
    );
    if (action === "cli cancel") {
      yield* session.control({ action: "start" });
      yield* session.control({ action: "stop" });
    } else {
      yield* Deferred.await(ready);
      yield* session.stopCapture(owner);
    }
    yield* entered;
    yield* TestClock.adjust(0);

    const respond = Deferred.succeed(reply, { text: "Cleaned." });
    if (turns >= 0) yield* respond;
    for (let turn = 0; turn < turns; turn += 1) yield* Effect.yieldNow;
    const acknowledged = yield* action === "skip"
      ? Effect.map(session.skipCleanup(owner), ({ skipped }) => skipped)
      : action === "cancel"
        ? Effect.map(session.cancelCapture(owner), ({ cancelled }) => cancelled)
        : Effect.map(
            session.control({ action: "cancel" }),
            (result) => result.ok && result.captureId !== null,
          );
    if (turns < 0) yield* respond;
    yield* TestClock.adjust(0);
    yield* Fiber.join(worker);

    const applied =
      action === "cli cancel"
        ? (yield* Queue.clear(queue)).some(
            (command) => command.type === "insertDictation" && command.cleanupReplacement,
          )
        : events.some(({ type }) => type === "cleanupApplied");
    expect(applied).toBe(!acknowledged);
    if (turns < 0) expect(acknowledged).toBe(true);
  }),
);

it.effect("does not expand a dotted dictionary term again after cleanup", () =>
  Effect.gen(function* () {
    const { stream, owner, session, next, calls } = yield* setup(true, 200, {
      text: "ask Opus 4.5 now",
      voice: {
        cleanup,
        customWords: [
          { term: "Opus 4.5", aliases: ["opus"] },
          { term: "Ћао", promptOnly: true },
        ],
      },
      clean: ({ transcript }) => Effect.succeed({ text: transcript + "." }),
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
      type: "cleanupApplied",
      text: "ask Opus 4.5 now.",
      rawText: "ask Opus 4.5 now",
    });
    // A prompt-only term helps speech recognition, but cleanup must not enforce it.
    expect(calls[0]?.dictionaryTerms).toEqual(["Opus 4.5"]);
  }),
);

it.effect.each([{ enabled: false }, { consentedAt: null }, { modelSelection: null }])(
  "requires all cleanup gates %o",
  (missing) =>
    Effect.gen(function* () {
      const { session, owner, stream, next, calls } = yield* setup(true, 200, {
        voice: { cleanup: { ...cleanup, ...missing } },
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      yield* next;
      yield* session.stopCapture(owner);
      expect((yield* Fiber.join(worker)).map(({ type }) => type)).toEqual([
        "ready",
        "transcribing",
        "completed",
      ]);
      expect(calls).toEqual([]);
    }),
);

it.effect(
  "controls targeted dictation and sends cleaned and raw spellings to the visible owner",
  () =>
    Effect.gen(function* () {
      const { session, hub, calls, requests, commands } = yield* setup(true, 200, {
        voice: { cleanup, customWords: [{ term: "personal", aliases: ["hello"] }] },
      });
      const queue = yield* hub
        .subscribe({ ownerConnection: Symbol(), focused: true })
        .pipe(Stream.toQueue({ capacity: 10 }));
      expect(yield* session.control({ action: "start", threadId: "missing" })).toMatchObject({
        status: 404,
      });
      expect(commands).toHaveLength(0);
      expect(yield* session.control({ action: "toggle", threadId: "target" })).toMatchObject({
        status: "recording",
      });
      expect(yield* Queue.take(queue)).toMatchObject({
        phase: "recording",
        targetThreadId: "target",
      });
      expect(yield* session.control({ action: "start" })).toMatchObject({ status: 409 });
      expect(yield* session.control({ action: "stop" })).toMatchObject({ status: "stopping" });
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "transcribing", transport: "batch" });
      const raw = yield* Queue.take(queue);
      expect(raw).toMatchObject({
        type: "insertDictation",
        source: "voice_control",
        targetThreadId: ThreadId.make("target"),
        text: "Хоботница",
        rawText: "Хоботница",
        cleaned: false,
        cleanupPending: true,
        mode: "append",
      });
      expect(raw).not.toHaveProperty("cleanupReplacement");
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "cleaning" });
      const replacement = yield* Queue.take(queue);
      expect(replacement).toMatchObject({
        type: "insertDictation",
        source: "voice_control",
        targetThreadId: ThreadId.make("target"),
        text: "Хоботница!",
        rawText: "Хоботница",
        cleaned: true,
        cleanupReplacement: true,
        mode: "append",
      });
      expect(replacement).not.toHaveProperty("cleanupPending");
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "idle" });
      expect(calls).toMatchObject([
        {
          transcript: "Хоботница",
          language: "sr",
          projectId: "project",
          dictionaryTerms: ["Хоботница", "personal"],
          contextHints: ["test", "repo"],
          modelSelection: cleanup.modelSelection,
          correctionCue: "исправка",
        },
      ]);
      const body = requests[0]!.body;
      if (body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
      expect(body.formData.get("prompt")).toBe("test, repo, Хоботница, personal.");
    }),
);

it.effect(
  "streams live dictionary-corrected partials during recording and skips batch upload on realtime completion",
  () =>
    Effect.gen(function* () {
      const capturedPrompts: Array<string | undefined> = [];
      const done = yield* Deferred.make<void>();
      const { session, owner, write, requests } = yield* setup(true, 200, {
        branch: "feat/voice-live",
        streamTranscribe: (input) => {
          capturedPrompts.push(input.prompt);
          return Stream.unwrap(
            Effect.gen(function* () {
              const firstChunk = yield* Deferred.make<void>();
              yield* input.pcmChunks.pipe(
                Stream.tap(() => Deferred.succeed(firstChunk, undefined)),
                Stream.runDrain,
                Effect.andThen(Deferred.succeed(done, undefined)),
                Effect.forkScoped,
              );
              return Stream.concat(
                Stream.fromEffect(Deferred.await(firstChunk)).pipe(
                  Stream.as({ type: "partial" as const, text: "hello world" }),
                ),
                Stream.fromEffect(Deferred.await(done)).pipe(
                  Stream.as({ type: "final" as const, text: "hello world!" }),
                ),
              );
            }),
          );
        },
      });
      const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
      const worker = yield* Effect.forkChild(
        Stream.runCollect(
          session
            .captureSession(owner, {
              projectId: ProjectId.make("project"),
              threadId: ThreadId.make("target"),
            })
            .pipe(Stream.tap((event) => Queue.offer(events, event))),
        ),
      );
      const ready = yield* Queue.take(events);
      expect(ready.type).toBe("ready");
      yield* write(Uint8Array.of(0, 128, 0, 64));
      const firstTwo = [yield* Queue.take(events), yield* Queue.take(events)];
      expect(firstTwo.some((e) => e.type === "level")).toBe(true);
      expect(firstTwo.find((e) => e.type === "partial")).toEqual({
        type: "partial",
        captureId: ready.captureId,
        text: "Хоботница world",
      });
      yield* session.stopCapture(owner);
      const collected = yield* Fiber.join(worker);
      expect(collected.at(-2)).toMatchObject({ type: "transcribing", transport: "live" });
      expect(collected.at(-1)).toMatchObject({
        type: "completed",
        transport: "live",
        text: "Хоботница world!",
        rawText: "Хоботница world!",
        cleaned: false,
      });
      expect(capturedPrompts).toEqual(["test, repo, feat/voice-live, Хоботница."]);
      expect(requests).toEqual([]);
    }),
);

it.effect("cancels a global capture without sending speech and releases the recorder", () =>
  Effect.gen(function* () {
    const { session, hub, requests, signals } = yield* setup();
    const queue = yield* hub
      .subscribe({ ownerConnection: Symbol() })
      .pipe(Stream.toQueue({ capacity: 4 }));
    expect(yield* session.control({ action: "start" })).toMatchObject({ status: "recording" });
    expect(yield* Queue.take(queue)).toMatchObject({ phase: "recording" });
    expect(yield* session.control({ action: "cancel" })).toMatchObject({ status: "cancelled" });
    expect(yield* Queue.take(queue)).toMatchObject({ phase: "idle" });
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect(requests).toEqual([]);
  }),
);

it.effect("honors a skip at the cleaning event before submitting any provider request", () =>
  Effect.gen(function* () {
    const { session, stream, owner, next, calls } = yield* setup(true, 200, { voice: { cleanup } });
    const worker = yield* stream.pipe(
      Stream.tap((event) => (event.type === "cleaning" ? session.skipCleanup(owner) : Effect.void)),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
      type: "cleanupFailed",
      reason: "skipped",
    });
    expect(calls).toEqual([]);
  }),
);

it.effect("a second toggle stops recording and cancel interrupts pending global cleanup", () =>
  Effect.gen(function* () {
    const { session, hub, entered } = yield* setup(true, 200, {
      voice: { cleanup },
      clean: () => Effect.never,
    });
    const queue = yield* hub
      .subscribe({ ownerConnection: Symbol() })
      .pipe(Stream.toQueue({ capacity: 8 }));
    // The hub keeps only the latest undelivered state, so take each one before causing the next.
    const expectPhase = Effect.fnUntraced(function* (phase: string) {
      expect(yield* Queue.take(queue)).toMatchObject({ type: "voiceStateChanged", phase });
    });
    expect(yield* session.control({ action: "toggle" })).toMatchObject({ status: "recording" });
    yield* expectPhase("recording");
    expect(yield* session.control({ action: "toggle" })).toMatchObject({ status: "stopping" });
    yield* expectPhase("transcribing");
    yield* entered;
    expect(yield* Queue.take(queue)).toMatchObject({ text: "Hello", cleanupPending: true });
    yield* expectPhase("cleaning");
    yield* session.control({ action: "cancel" });
    yield* expectPhase("idle");
    expect(yield* Queue.size(queue)).toBe(0);
  }),
);

it.effect.each(["skip", "cancel"] as const)(
  "lets a local owner %s CLI cleanup only by capture ID",
  (action) =>
    Effect.gen(function* () {
      const { session, hub, entered, owner } = yield* setup(true, 200, {
        voice: { cleanup },
        clean: () => Effect.never,
      });
      const queue = yield* hub
        .subscribe({ ownerConnection: owner })
        .pipe(Stream.toQueue({ capacity: 8 }));
      const result = yield* session.control({ action: "start" });
      if (!result.ok || !result.captureId) return yield* Effect.die("Expected a capture ID");
      const { captureId } = result;
      // The hub keeps only the latest undelivered state, so take each one before causing the next.
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "recording", captureId });
      expect(yield* session.stopCapture(owner)).toEqual({ stopping: false });
      expect(yield* session.cancelCapture(owner, "stale")).toEqual({ cancelled: false });
      expect(yield* session.stopCapture(owner, captureId)).toEqual({ stopping: true });
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "transcribing", captureId });
      yield* entered;
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "insertDictation",
        captureId,
        text: "Hello",
        cleanupPending: true,
      });
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "cleaning", captureId });
      expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
      expect(yield* session.cancelCapture(owner)).toEqual({ cancelled: false });
      if (action === "skip") {
        expect(yield* session.skipCleanup(owner, captureId)).toEqual({ skipped: true });
      } else {
        expect(yield* session.cancelCapture(owner, captureId)).toEqual({ cancelled: true });
      }
      const ended = yield* Queue.take(queue);
      expect(ended).toMatchObject({ phase: "idle", captureId });
      // Only a cancel carries a message, which keeps the window from sending the raw text.
      expect("errorMessage" in ended).toBe(action === "cancel");
    }),
);

it.effect("keeps CLI dictation in the window that started it when focus moves", () =>
  Effect.gen(function* () {
    const { session, hub, owner } = yield* setup();
    const first = yield* hub
      .subscribe({ ownerConnection: owner, windowId: "first", focused: true })
      .pipe(Stream.toQueue({ capacity: 6 }));
    const started = yield* session.control({ action: "start" });
    if (!started.ok) return yield* Effect.die("Expected a recording");
    const { captureId } = started;
    expect(yield* Queue.take(first)).toMatchObject({ phase: "recording", captureId });
    const second = yield* hub
      .subscribe({ ownerConnection: Symbol(), focused: true })
      .pipe(Stream.toQueue({ capacity: 6 }));
    yield* TestClock.adjust(0);
    yield* hub.markWindowPresence(owner, { windowId: "first", visible: false, focused: false });
    yield* session.control({ action: "stop" });
    expect(yield* Queue.take(first)).toMatchObject({ phase: "transcribing", captureId });
    expect(yield* Queue.take(first)).toMatchObject({ type: "insertDictation", captureId });
    expect(yield* Queue.take(first)).toMatchObject({ phase: "idle", captureId });
    expect(yield* Queue.size(second)).toBe(0);
  }),
);

it.effect.each([undefined, "target"])(
  "pins a capture to the requesting window when focus moves while the microphone starts (%s)",
  (threadId) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const microphone = yield* makeMicrophone(gate);
      const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
      const open = (windowId: string) =>
        hub
          .subscribe({
            ownerConnection: Symbol(),
            windowId,
            focused: true,
            activeThreadId: ThreadId.make(windowId),
          })
          .pipe(Stream.toQueue({ capacity: 8 }), Effect.tap(TestClock.adjust(0)));
      const first = yield* open("first");
      const starting = yield* Effect.forkChild(
        session.control({ action: "start", ...(threadId === undefined ? {} : { threadId }) }),
      );
      yield* microphone.starting;
      const second = yield* open("second");
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(starting)).toMatchObject({ status: "recording" });
      const targetThreadId = threadId ?? "first";
      expect(yield* Queue.take(first)).toMatchObject({ phase: "recording", targetThreadId });
      yield* session.control({ action: "stop" });
      expect(yield* Queue.take(first)).toMatchObject({ phase: "transcribing" });
      expect(yield* Queue.take(first)).toMatchObject({ type: "insertDictation", targetThreadId });
      expect(yield* Queue.take(first)).toMatchObject({ phase: "idle" });
      expect(yield* Queue.size(second)).toBe(0);
    }),
);

it.effect("cancels a CLI capture while its microphone is still starting", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const microphone = yield* makeMicrophone(gate);
    const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
    const queue = yield* ownerQueue(hub);
    yield* TestClock.adjust(0);
    const starting = yield* Effect.forkChild(session.control({ action: "start" }));
    yield* microphone.starting;
    const cancelled = { ok: true, status: "cancelled", captureId: null };
    expect(yield* session.control({ action: "cancel" })).toEqual(cancelled);
    // The gate is still closed, so nothing waited for the microphone.
    expect(yield* Fiber.join(starting)).toEqual(cancelled);
    yield* Deferred.succeed(gate, undefined);
    yield* TestClock.adjust(0);
    expect(microphone.started).toEqual([]);
    expect(yield* Queue.size(queue)).toBe(0);
    expect(yield* session.control({ action: "start" })).toMatchObject({ status: "recording" });
  }),
);

it.effect("never reports a cockpit capture as ready once it was cancelled while starting", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const microphone = yield* makeMicrophone(gate);
    const { session, stream, requests } = yield* setup(true, 200, { capture: microphone.layer });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* microphone.starting;
    yield* session.control({ action: "cancel" });
    yield* Deferred.succeed(gate, undefined);
    expect(yield* Fiber.join(worker)).toEqual([{ type: "cancelled", captureId: "1" }]);
    expect(requests).toEqual([]);
  }),
);

it.effect("forwards CLI levels at most every 100 ms and reports live dialect before words", () =>
  Effect.gen(function* () {
    const { session, hub, write } = yield* setup(true, 200, {
      streamTranscribe: () =>
        Stream.concat(
          Stream.succeed({ type: "dialect" as const, dialect: "vllm" as const }),
          Stream.never,
        ),
    });
    const queue = yield* ownerQueue(hub);
    const started = yield* session.control({ action: "start" });
    if (!started.ok) return yield* Effect.die("Expected a recording");
    const { captureId } = started;
    yield* TestClock.adjust(0);
    yield* write(Uint8Array.of(0, 128));
    yield* TestClock.adjust(0);
    const initial = yield* Queue.clear(queue);
    expect(initial.filter((e) => e.type === "voiceStateChanged").at(-1)).toMatchObject({
      captureId,
      phase: "recording",
      transport: "live",
    });
    expect(initial.filter((e) => e.type === "voiceLevel")).toEqual([
      { type: "voiceLevel", source: "voice_control", captureId, peak: 1, rms: Math.sqrt(0.5) },
    ]);
    yield* TestClock.adjust(50);
    yield* write(Uint8Array.of(0, 64));
    yield* TestClock.adjust(50);
    expect(yield* Queue.clear(queue)).toEqual([]);
    yield* write(Uint8Array.of(0, 32));
    expect(yield* Queue.take(queue)).toEqual({
      type: "voiceLevel",
      source: "voice_control",
      captureId,
      peak: 0.25,
      rms: 0.25,
    });
    yield* session.control({ action: "cancel" });
  }),
);

it.effect(
  "forwards live dictionary-corrected partials with startedAtMs during CLI voice control",
  () =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      const { session, hub, write, requests } = yield* setup(true, 200, {
        streamTranscribe: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const firstChunk = yield* Deferred.make<void>();
              yield* input.pcmChunks.pipe(
                Stream.tap(() => Deferred.succeed(firstChunk, undefined)),
                Stream.runDrain,
                Effect.andThen(Deferred.succeed(done, undefined)),
                Effect.forkScoped,
              );
              return Stream.concat(
                Stream.fromEffect(Deferred.await(firstChunk)).pipe(
                  Stream.as({ type: "partial" as const, text: "hello world" }),
                ),
                Stream.fromEffect(Deferred.await(done)).pipe(
                  Stream.as({ type: "final" as const, text: "hello world!" }),
                ),
              );
            }),
          ),
      });
      const queue = yield* hub
        .subscribe({ ownerConnection: Symbol(), focused: true })
        .pipe(Stream.toQueue({ capacity: 8 }));
      const started = yield* session.control({ action: "toggle", threadId: "target" });
      expect(started).toMatchObject({ ok: true, status: "recording" });
      const readyState = yield* Queue.take(queue);
      expect(readyState).toMatchObject({
        type: "voiceStateChanged",
        phase: "recording",
        targetThreadId: "target",
      });
      if (readyState.type !== "voiceStateChanged" || readyState.startedAtMs === undefined) {
        return yield* Effect.die("Expected initial recording voiceStateChanged with startedAtMs");
      }
      yield* write(Uint8Array.of(0, 128, 0, 64));
      const updates = [yield* Queue.take(queue), yield* Queue.take(queue)];
      expect(updates.find((event) => event.type === "voiceLevel")).toMatchObject({ peak: 1 });
      expect(updates.find((event) => event.type === "voiceStateChanged")).toMatchObject({
        type: "voiceStateChanged",
        phase: "recording",
        transport: "live",
        targetThreadId: "target",
        startedAtMs: readyState.startedAtMs,
        partialText: "Хоботница world",
      });
      expect(yield* session.control({ action: "toggle", threadId: "target" })).toMatchObject({
        ok: true,
        status: "stopping",
      });
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "voiceStateChanged",
        phase: "transcribing",
        transport: "live",
      });
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "insertDictation",
        source: "voice_control",
        targetThreadId: "target",
        text: "Хоботница world!",
        rawText: "Хоботница world!",
        cleaned: false,
      });
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "voiceStateChanged",
        phase: "idle",
        captureId: readyState.captureId,
      });
      expect(requests).toEqual([]);
    }),
);

it.effect("sends the draft to consented cleanup but never to the speech service", () =>
  Effect.gen(function* () {
    const realtimePrompts: Array<string | undefined> = [];
    const { session, owner, stream, next, calls, requests } = yield* setup(true, 200, {
      voice: { cleanup },
      streamTranscribe: (input) => {
        realtimePrompts.push(input.prompt);
        return Stream.empty;
      },
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({ type: "cleanupApplied" });
    expect(realtimePrompts).toEqual([undefined]);
    const body = requests[0]!.body;
    if (body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
    expect(body.formData.get("prompt")).toBeNull();
    expect(calls).toMatchObject([{ draftContext: "context" }]);
  }),
);

it.effect.each([
  ["a stream defect", () => Stream.die("realtime defect")],
  [
    "a synchronous throw",
    () => {
      throw new Error("realtime defect");
    },
  ],
] as const)("falls back to batch transcription after %s", ([, streamTranscribe]) =>
  Effect.gen(function* () {
    const { session, owner, stream, next, requests } = yield* setup(true, 200, {
      streamTranscribe,
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({ type: "completed", text: "Hello" });
    expect(requests).toHaveLength(1);
  }),
);

const liveEndpoint = { baseUrl: "http://localhost:8888", model: "whisper" };
const offlineEndpoint = { baseUrl: "http://127.0.0.1:8001", model: "large-v3" };
const dualPassVoice = (overrides: Partial<VoiceFinalPassSettings> = {}) => ({
  local: { ...liveEndpoint, finalPass: { enabled: true, ...overrides } },
  customWords: [{ term: "Hobotnica", aliases: ["octopus"] }],
});

const stopWithFinalPass = Effect.fnUntraced(function* (
  options: NonNullable<Parameters<typeof setup>[2]>,
) {
  const { session, owner, stream, next, requests } = yield* setup(true, 200, {
    voice: dualPassVoice(),
    ...options,
  });
  const settlements: unknown[] = [];
  const logger = Logger.make(({ message, fiber }) => {
    if (Array.isArray(message) && message[0] === "voice.capture.settled") {
      settlements.push({ ...message[1], ...fiber.getRef(CurrentLogAnnotations) });
    }
  });
  const worker = yield* Stream.runCollect(stream).pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.forkChild,
  );
  expect((yield* next).type).toBe("ready");
  yield* session.stopCapture(owner);
  return { worker, requests, settlements };
});

it.effect("starts the final pass on stop and releases pending realtime on offline success", () =>
  Effect.gen(function* () {
    const entered =
      yield* Deferred.make<
        Parameters<VoiceTranscription.VoiceTranscription["Service"]["transcribe"]>[0]
      >();
    const released = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const { worker, settlements } = yield* stopWithFinalPass({
      streamTranscribe: () =>
        Stream.never.pipe(Stream.ensuring(Deferred.succeed(released, undefined))),
      transcribe: (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, input);
          yield* Deferred.await(finish);
          return { text: "octopus\u202e offline" };
        }),
    });
    const input = yield* Deferred.await(entered);
    expect(input).toMatchObject({
      ...liveEndpoint,
      language: "sr",
      prompt: "Hobotnica.",
      sendPrompt: true,
    });
    expect(input.wavBytes.byteLength).toBeGreaterThan(44);
    expect(yield* Deferred.isDone(released)).toBe(false);
    yield* TestClock.adjust("250 millis");
    yield* Deferred.succeed(finish, undefined);
    const events = yield* Fiber.join(worker);
    expect(events.at(-2)).toMatchObject({ type: "transcribing", transport: "dual_pass" });
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      transport: "dual_pass",
      text: "Hobotnica offline",
    });
    expect(yield* Deferred.isDone(released)).toBe(true);
    expect(settlements).toMatchObject([{ path: "dual_pass", batchMs: 250, fallbackCode: null }]);
  }),
);

it.effect("uses separate offline settings and suppresses only the final pass prompt", () =>
  Effect.gen(function* () {
    const live: VoiceTranscription.StreamTranscriptionInput[] = [];
    const { worker, requests } = yield* stopWithFinalPass({
      voice: dualPassVoice({ ...offlineEndpoint, sendPrompt: false }),
      streamTranscribe: (input) => {
        live.push(input);
        return Stream.succeed({ type: "final", text: "live" });
      },
    });
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({ type: "completed", text: "Hello" });
    expect(live).toMatchObject([{ ...liveEndpoint, prompt: "Hobotnica.", language: "sr" }]);
    expect(requests.map(({ url }) => url)).toEqual([
      offlineEndpoint.baseUrl + "/v1/audio/transcriptions",
    ]);
    const body = requests[0]!.body;
    if (body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
    expect(body.formData.get("model")).toBe(offlineEndpoint.model);
    expect(body.formData.get("prompt")).toBeNull();
  }),
);

const offlineFailure = new VoiceTranscriptionError({
  code: "http_error",
  detail: "Offline failed.",
});

it.effect.each(["http_error", "empty_transcript", "timeout"] as const)(
  "uses realtime after final pass %s",
  (code) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { worker, settlements } = yield* stopWithFinalPass({
        streamTranscribe: () => Stream.succeed({ type: "final", text: "live octopus\u202e" }),
        transcribe: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            if (code === "timeout") return yield* Effect.never;
            if (code === "http_error") return yield* offlineFailure;
            return { text: "\u202e" };
          }),
      });
      yield* Deferred.await(started);
      if (code === "timeout") {
        yield* TestClock.adjust("14999 millis");
        expect(settlements).toEqual([]);
        yield* TestClock.adjust("1 millis");
      }
      expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
        type: "completed",
        text: "live Hobotnica",
      });
      expect(settlements).toMatchObject([
        { path: "realtime", fallbackCode: code, batchMs: code === "timeout" ? 15000 : 0 },
      ]);
    }),
);

it.effect.each([true, false])(
  "salvages live partials without retrying the failed endpoint (partial %s)",
  (partial) =>
    Effect.gen(function* () {
      let attempts = 0;
      const { worker, settlements } = yield* stopWithFinalPass({
        streamTranscribe: () =>
          partial ? Stream.succeed({ type: "partial", text: "octopus live" }) : Stream.empty,
        transcribe: () => {
          attempts++;
          return Effect.fail(offlineFailure);
        },
      });
      const last = (yield* Fiber.join(worker)).at(-1);
      expect(last).toMatchObject(
        partial
          ? { type: "completed", text: "Hobotnica live" }
          : { type: "error", code: "http_error" },
      );
      expect(attempts).toBe(1);
      expect(settlements).toMatchObject([
        { path: partial ? "realtime" : null, fallbackCode: "http_error" },
      ]);
    }),
);

it.effect(
  "tries the live batch endpoint when offline fails and the realtime final sanitizes to empty",
  () =>
    Effect.gen(function* () {
      const endpoints: string[] = [];
      const { worker, settlements } = yield* stopWithFinalPass({
        voice: dualPassVoice(offlineEndpoint),
        streamTranscribe: () => Stream.succeed({ type: "final", text: "\u202e" }),
        transcribe: ({ baseUrl }) => {
          endpoints.push(baseUrl);
          return baseUrl === liveEndpoint.baseUrl
            ? Effect.succeed({ text: "batch" })
            : Effect.fail(offlineFailure);
        },
      });
      expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
        type: "completed",
        text: "batch",
      });
      expect(endpoints).toEqual([offlineEndpoint.baseUrl, liveEndpoint.baseUrl]);
      expect(settlements).toMatchObject([{ path: "batch", fallbackCode: "http_error" }]);
    }),
);

it.effect(
  "retries live batch on the same endpoint when finalPass uses a different model, and deduplicates trailing slashes",
  () =>
    Effect.gen(function* () {
      const models: string[] = [];
      const { worker } = yield* stopWithFinalPass({
        voice: dualPassVoice({ baseUrl: `${liveEndpoint.baseUrl}/`, model: "offline-model" }),
        streamTranscribe: () => Stream.empty,
        transcribe: ({ model }) => {
          models.push(model);
          return model === liveEndpoint.model
            ? Effect.succeed({ text: "recovered live batch" })
            : Effect.fail(offlineFailure);
        },
      });
      expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
        type: "completed",
        text: "recovered live batch",
      });
      expect(models).toEqual(["offline-model", liveEndpoint.model]);

      let trailingSlashAttempts = 0;
      const dedup = yield* stopWithFinalPass({
        voice: dualPassVoice({ baseUrl: `${liveEndpoint.baseUrl}/`, model: liveEndpoint.model }),
        streamTranscribe: () => Stream.empty,
        transcribe: () => {
          trailingSlashAttempts++;
          return Effect.fail(offlineFailure);
        },
      });
      expect((yield* Fiber.join(dedup.worker)).at(-1)).toMatchObject({
        type: "error",
        code: "http_error",
      });
      expect(trailingSlashAttempts).toBe(1);
    }),
);

it.effect("interrupts realtime that stalls for 15 seconds before the batch fallback", () =>
  Effect.gen(function* () {
    let requestsAtRelease: number | undefined;
    const setupResult = yield* setup(true, 200, {
      streamTranscribe: () =>
        Stream.never.pipe(
          Stream.ensuring(
            Effect.sync(() => {
              requestsAtRelease = requests.length;
            }),
          ),
        ),
    });
    const { session, owner, stream, next, requests } = setupResult;
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* next).type).toBe("transcribing");
    yield* TestClock.adjust("14999 millis");
    expect(requestsAtRelease).toBeUndefined();
    expect(requests).toEqual([]);
    yield* TestClock.adjust("1 millis");
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({ type: "completed", text: "Hello" });
    expect(requestsAtRelease).toBe(0);
    expect(requests).toHaveLength(1);
  }),
);

it.effect("releases realtime before cleanup starts and when a recording is cancelled", () =>
  Effect.gen(function* () {
    for (const action of ["stop", "cancel"] as const) {
      const released = yield* Deferred.make<void>();
      const { session, owner, stream, next, requests } = yield* setup(true, 200, {
        voice: { cleanup },
        // Keep the connection open after the final result, as a real socket can.
        streamTranscribe: (input) =>
          Stream.fromEffect(Stream.runDrain(input.pcmChunks)).pipe(
            Stream.as({ type: "final" as const, text: "done" }),
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(released, undefined)),
          ),
        clean: ({ transcript }) =>
          Effect.map(Deferred.isDone(released), (done) => ({
            text: done ? "released" : transcript,
          })),
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      yield* next;
      yield* action === "stop" ? session.stopCapture(owner) : session.cancelCapture(owner);
      expect((yield* Fiber.join(worker)).at(-1)).toMatchObject(
        action === "stop" ? { type: "cleanupApplied", text: "released" } : { type: "cancelled" },
      );
      expect(yield* Deferred.isDone(released)).toBe(true);
      expect(requests).toEqual([]);
    }
  }),
);

it.effect("keeps only the latest partial for a slow client", () =>
  Effect.gen(function* () {
    const burst = yield* Deferred.make<void>();
    const { session, owner, stream, next } = yield* setup(true, 200, {
      streamTranscribe: (input) =>
        Stream.make("one", "one two", "one two three").pipe(
          Stream.map((text) => ({ type: "partial" as const, text })),
          Stream.concat(Stream.fromEffect(Deferred.succeed(burst, undefined)).pipe(Stream.drain)),
          Stream.concat(
            Stream.fromEffect(Stream.runDrain(input.pcmChunks)).pipe(
              Stream.as({ type: "final" as const, text: "one two three" }),
            ),
          ),
        ),
    });
    const worker = yield* stream.pipe(
      Stream.tap((event) => (event.type === "ready" ? Deferred.await(burst) : Effect.void)),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* next;
    expect(yield* next).toMatchObject({ type: "partial", text: "one two three" });
    yield* session.stopCapture(owner);
    const events = yield* Fiber.join(worker);
    expect(events.map(({ type }) => type)).toEqual([
      "ready",
      "partial",
      "transcribing",
      "completed",
    ]);
  }),
);

const ownerQueue = (hub: CockpitUiCommandHub["Service"]) =>
  hub
    .subscribe({ ownerConnection: Symbol(), windowId: "window", focused: true })
    .pipe(Stream.toQueue({ capacity: 32 }));

it.effect.each(["stop", "toggle"] as const)(
  "CLI %s skips the newest eligible cleanup when no microphone is active",
  (action) =>
    Effect.gen(function* () {
      const microphone = yield* makeMicrophone();
      const { session, hub } = yield* setup(true, 200, {
        capture: microphone.layer,
        voice: { cleanup },
        clean: () => Effect.never,
      });
      const queue = yield* hub.subscribe({ ownerConnection: Symbol() }).pipe(
        Stream.filter(
          (event) =>
            event.type === "voiceStateChanged" &&
            (event.phase === "cleaning" || event.phase === "idle"),
        ),
        Stream.toQueue({ capacity: 4 }),
      );
      const record = Effect.gen(function* () {
        expect(yield* session.control({ action: "toggle", issuedAtMs: 100 })).toMatchObject({
          status: "recording",
        });
        yield* session.control({ action: "toggle" });
        expect(yield* Queue.take(queue)).toMatchObject({ phase: "cleaning" });
      });
      yield* record;
      if (action === "toggle") yield* record;
      expect(yield* session.control({ action: "stop", issuedAtMs: 99 })).toMatchObject({
        status: 409,
      });
      const captureId = action === "stop" ? "1" : "2";
      expect(yield* session.control({ action })).toEqual({
        ok: true,
        status: "stopping",
        captureId,
      });
      const ended = yield* Queue.take(queue);
      expect(ended).toMatchObject({ phase: "idle", captureId });
      expect(ended).not.toHaveProperty("errorMessage");
    }),
);

it.effect("inserts raw text in start order without waiting for earlier cleanups", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const cleanups = yield* Queue.unbounded<Deferred.Deferred<{ text: string }>>();
    const { session, hub } = yield* setup(true, 200, {
      capture: microphone.layer,
      voice: { cleanup },
      clean: () =>
        Effect.gen(function* () {
          const result = yield* Deferred.make<{ text: string }>();
          yield* Queue.offer(cleanups, result);
          return yield* Deferred.await(result);
        }),
    });
    const queue = yield* ownerQueue(hub);
    const record = Effect.gen(function* () {
      expect(yield* session.control({ action: "toggle" })).toMatchObject({ status: "recording" });
      expect(yield* session.control({ action: "toggle" })).toMatchObject({ status: "stopping" });
      return yield* Queue.take(cleanups);
    });
    const first = yield* record;
    const second = yield* record;
    expect(yield* session.control({ action: "start" })).toEqual({
      ok: false,
      status: 409,
      error: "busy",
    });
    yield* TestClock.adjust(0);
    const raw = (yield* Queue.clear(queue)).filter(({ type }) => type === "insertDictation");
    expect(raw).toMatchObject([
      { captureId: "1", text: "Hello", cleanupPending: true },
      { captureId: "2", text: "Hello", cleanupPending: true },
    ]);
    yield* Deferred.succeed(second, { text: "second" });
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(first, { text: "first" });
    yield* TestClock.adjust(0);
    expect(yield* Queue.clear(queue)).toMatchObject([
      { type: "insertDictation", captureId: "2", text: "second", cleanupReplacement: true },
      { phase: "idle", captureId: "2" },
      { type: "insertDictation", captureId: "1", text: "first", cleanupReplacement: true },
      { phase: "idle", captureId: "1" },
    ]);
    expect(yield* session.control({ action: "start" })).toMatchObject({ captureId: "3" });
  }),
);

it.effect("cancels the recording first, then the newest capture still being finalized", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const { session, hub, entered } = yield* setup(true, 200, {
      capture: microphone.layer,
      voice: { cleanup },
      clean: () => Effect.never,
    });
    const queue = yield* ownerQueue(hub);
    yield* session.control({ action: "start" });
    yield* session.control({ action: "stop" });
    yield* entered;
    yield* session.control({ action: "start" });
    yield* TestClock.adjust(0);
    yield* Queue.clear(queue);
    for (const captureId of ["2", "1"]) {
      expect(yield* session.control({ action: "cancel" })).toMatchObject({ captureId });
      yield* TestClock.adjust(0);
      expect(yield* Queue.clear(queue)).toMatchObject([{ phase: "idle", captureId }]);
    }
    expect(yield* session.control({ action: "cancel" })).toEqual({
      ok: true,
      status: "cancelled",
      captureId: null,
    });
  }),
);

it.effect("starts the next recording as soon as a stopping microphone is released", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
    yield* ownerQueue(hub);
    yield* session.control({ action: "start" });
    yield* microphone.holdRelease;
    yield* session.control({ action: "stop" });
    const next = yield* Effect.forkChild(session.control({ action: "toggle" }));
    yield* TestClock.adjust(0);
    expect(microphone.started).toEqual(["1"]);
    yield* microphone.release;
    expect(yield* Fiber.join(next)).toMatchObject({ status: "recording", captureId: "2" });
  }),
);

it.effect("stops the microphone without resolving the thread and refuses a stale start", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
    yield* ownerQueue(hub);
    yield* session.control({ action: "start", issuedAtMs: 100 });
    expect(
      yield* session.control({ action: "stop", threadId: "missing", issuedAtMs: 300 }),
    ).toMatchObject({ status: "stopping", captureId: "1" });
    for (const issuedAtMs of [200, 300]) {
      expect(yield* session.control({ action: "start", issuedAtMs })).toMatchObject({
        status: "cancelled",
      });
    }
    expect(microphone.started).toEqual(["1"]);
    expect(yield* session.control({ action: "start", issuedAtMs: 301 })).toMatchObject({
      status: "recording",
    });
  }),
);

it.effect("ignores a stop or cancel issued before the current recording", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
    yield* ownerQueue(hub);
    yield* session.control({ action: "start", issuedAtMs: 200 });
    expect(yield* session.control({ action: "cancel", issuedAtMs: 100 })).toEqual({
      ok: true,
      status: "cancelled",
      captureId: null,
    });
    expect(yield* session.control({ action: "stop", issuedAtMs: 199 })).toMatchObject({
      ok: false,
      error: "not_recording",
    });
    expect(yield* session.control({ action: "stop", issuedAtMs: 200 })).toMatchObject({
      status: "stopping",
      captureId: "1",
    });
  }),
);

it.effect("keeps CLI control working after the system clock moves back", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const { session, hub } = yield* setup(true, 200, { capture: microphone.layer });
    yield* ownerQueue(hub);
    const control = (action: "start" | "cancel", issuedAtMs: number) =>
      session.control({ action, issuedAtMs });
    yield* control("start", 100_000);
    expect(yield* control("cancel", 60_000)).toMatchObject({ captureId: "1" });
    yield* control("start", 100_000);
    yield* control("cancel", 100_001);
    expect(yield* control("start", 70_001)).toMatchObject({ status: "cancelled" });
    expect(yield* control("start", 70_000)).toMatchObject({ status: "recording" });
    // Requests are ordered by the new clock again.
    expect(yield* control("cancel", 70_002)).toMatchObject({ captureId: "3" });
    expect(yield* control("start", 70_001)).toMatchObject({ status: "cancelled" });
    expect(yield* control("start", 70_003)).toMatchObject({ status: "recording" });
  }),
);

it.effect("requires a connected cockpit owner and targets the thread it shows", () =>
  Effect.gen(function* () {
    const { session, hub, requests, commands } = yield* setup();
    expect(yield* session.control({ action: "start" })).toEqual({
      ok: false,
      status: 503,
      error: "cockpit_unavailable",
    });
    expect(commands).toEqual([]);
    const queue = yield* hub
      .subscribe({ ownerConnection: Symbol(), activeThreadId: ThreadId.make("target") })
      .pipe(Stream.toQueue({ capacity: 8 }));
    yield* TestClock.adjust(0);
    yield* session.control({ action: "start", language: "fr" });
    expect(yield* Queue.take(queue)).toMatchObject({ targetThreadId: "target" });
    yield* session.control({ action: "stop" });
    expect(yield* Queue.take(queue)).toMatchObject({ phase: "transcribing" });
    expect(yield* Queue.take(queue)).toMatchObject({
      type: "insertDictation",
      targetThreadId: "target",
      text: "Хоботница",
    });
    const body = requests[0]!.body;
    if (body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
    expect(body.formData.get("prompt")).toBe("test, repo, Хоботница.");
    expect(body.formData.get("language")).toBe("fr");
  }),
);

it.effect.each(["stop", "toggle", "cancel"] as const)(
  "lets CLI %s end a recording started in cockpit",
  (action) =>
    Effect.gen(function* () {
      const { session, stream, next } = yield* setup();
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      const { captureId } = yield* next;
      expect(yield* session.control({ action: "start" })).toMatchObject({ status: 409 });
      expect(yield* session.control({ action })).toEqual({
        ok: true,
        status: action === "cancel" ? "cancelled" : "stopping",
        captureId,
      });
      const events = (yield* Fiber.join(worker)).map(({ type }) => type);
      expect(events).toEqual(
        action === "cancel" ? ["ready", "cancelled"] : ["ready", "transcribing", "completed"],
      );
      expect(yield* session.control({ action: "stop" })).toMatchObject({ status: 409 });
    }),
);

it.effect("keeps the live words when realtime and batch transcription both fail", () =>
  Effect.gen(function* () {
    const { session, owner, stream, next, requests } = yield* setup(true, 500, {
      streamTranscribe: () =>
        Stream.concat(
          Stream.succeed({ type: "partial" as const, text: "kept words" }),
          Stream.die("realtime defect"),
        ),
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    expect(yield* next).toMatchObject({ type: "partial" });
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
      type: "completed",
      text: "kept words",
    });
    expect(requests).toHaveLength(1);
  }),
);

it.effect.each([
  ["a\u0000\u202eb\r\nc\td\u2069", { type: "completed", text: "ab\nc\td" }],
  ["\u202e\u0007", { type: "error", code: "empty_transcript" }],
  ["Ћ".repeat(40_000), { type: "completed", text: "Ћ".repeat(32_768) }],
] as const)("sanitizes and bounds the final transcript %#", ([text, expected]) =>
  Effect.gen(function* () {
    const { session, owner, stream, next } = yield* setup(true, 200, { text });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* session.stopCapture(owner);
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject(expected);
  }),
);

it.effect("sanitizes and bounds live partials after expanding the dictionary", () =>
  Effect.gen(function* () {
    const partials = yield* Queue.unbounded<string>();
    const { session, owner, stream, next } = yield* setup(true, 200, {
      voice: {
        customWords: [
          { term: "a\u202eb", aliases: ["flip"] },
          { term: "\u202e", aliases: ["hidden"] },
          { term: "x".repeat(128), aliases: ["big"] },
        ],
      },
      streamTranscribe: () =>
        Stream.fromQueue(partials).pipe(Stream.map((text) => ({ type: "partial" as const, text }))),
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    yield* Queue.offer(partials, "flip");
    expect(yield* next).toMatchObject({ type: "partial", text: "ab" });
    yield* Queue.offer(partials, "hidden");
    yield* TestClock.adjust(0);
    yield* Queue.offer(partials, "big ".repeat(1000));
    const partial = yield* next;
    if (partial.type !== "partial") return yield* Effect.die("Expected a partial");
    expect(partial.text).toHaveLength(64 * 1024);
    yield* session.cancelCapture(owner);
    const events = yield* Fiber.join(worker);
    expect(events.map(({ type }) => type)).toEqual(["ready", "partial", "partial", "cancelled"]);
  }),
);

it.effect.each([{ consentedAt: null }, { enabled: false }])(
  "keeps the raw text when cleanup is withdrawn midway %o",
  (withdrawn) =>
    Effect.gen(function* () {
      const { session, owner, stream, next, entered, update } = yield* setup(true, 200, {
        voice: { cleanup },
        clean: () => Effect.never,
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      yield* next;
      yield* session.stopCapture(owner);
      yield* entered;
      yield* update({ cleanup: withdrawn });
      expect((yield* Fiber.join(worker)).slice(-3)).toMatchObject([
        { type: "completed", text: "Hello", cleaned: false },
        { type: "cleaning" },
        { type: "cleanupFailed", reason: "skipped" },
      ]);
    }),
);

it.effect("holds back raw text of a later CLI capture that is cancelled before its turn", () =>
  Effect.gen(function* () {
    const microphone = yield* makeMicrophone();
    const transcripts = yield* Queue.unbounded<Deferred.Deferred<{ text: string }>>();
    const { session, hub, calls } = yield* setup(true, 200, {
      capture: microphone.layer,
      voice: { cleanup },
      clean: () => Effect.never,
      transcribe: () =>
        Effect.gen(function* () {
          const result = yield* Deferred.make<{ text: string }>();
          yield* Queue.offer(transcripts, result);
          return yield* Deferred.await(result);
        }),
    });
    const queue = yield* ownerQueue(hub);
    const record = Effect.gen(function* () {
      yield* session.control({ action: "start" });
      yield* session.control({ action: "stop" });
      return yield* Queue.take(transcripts);
    });
    const first = yield* record;
    const second = yield* record;
    yield* Deferred.succeed(second, { text: "second" });
    yield* TestClock.adjust(0);
    expect(yield* session.control({ action: "cancel" })).toMatchObject({ captureId: "2" });
    yield* Deferred.succeed(first, { text: "first" });
    yield* TestClock.adjust(0);
    const inserted = (yield* Queue.clear(queue)).filter(({ type }) => type === "insertDictation");
    expect(inserted).toMatchObject([{ captureId: "1", text: "first" }]);
    expect(calls).toHaveLength(1);
  }),
);

it.effect.each(["cancel", "disable"] as const)(
  "interrupts realtime before %s ends its audio, so nothing is committed",
  (action) =>
    Effect.gen(function* () {
      let committed = false;
      const { session, owner, stream, next, disable } = yield* setup(true, 200, {
        streamTranscribe: (input) =>
          Stream.fromEffect(
            Stream.runDrain(input.pcmChunks).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  committed = true;
                }),
              ),
            ),
          ).pipe(Stream.drain),
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      yield* next;
      yield* action === "cancel" ? session.cancelCapture(owner) : disable;
      expect((yield* Fiber.join(worker)).map(({ type }) => type)).toEqual(["ready", "cancelled"]);
      expect(committed).toBe(false);
    }),
);

it.effect("logs one settlement without transcript, draft, prompt or device text", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const { session, owner, stream, next } = yield* setup(true, 200, {
      voice: { cleanup },
      streamTranscribe: () =>
        Stream.concat(
          Stream.make(
            { type: "dialect" as const, dialect: "whisperlivekit" as const },
            { type: "partial" as const, text: "Hello" },
          ),
          Stream.die("Hello defect"),
        ),
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    yield* next;
    expect((yield* next).type).toBe("partial");
    yield* session.stopCapture(owner);
    const events = yield* Fiber.join(worker);
    expect(events.find((event) => event.type === "completed")).toMatchObject({
      transport: "batch",
    });
    expect(logs.named("voice.capture.settled")).toEqual([
      [
        "voice.capture.settled",
        {
          source: "cockpit",
          dialect: "whisperlivekit",
          path: "batch",
          fallbackCode: "defect",
          cleanupOutcome: "cleaned",
          outcome: "completed",
          firstPartialMs: 0,
          stopToFinalMs: 0,
          audioMs: 0,
          finalChars: 6,
          cleanupMs: 0,
        },
      ],
    ]);
    expect(JSON.stringify(logs.messages)).not.toMatch(/Hello|context|mic|repo/);
  }).pipe(Effect.provide(logs.layer));
});

it.effect(
  "waits for an interrupted test_mic recorder to exit instead of failing the next capture as busy",
  () =>
    Effect.gen(function* () {
      const teardownStarted = yield* Deferred.make<void>();
      const allowExit = yield* Deferred.make<void>();
      let starts = 0;
      const slowExitCapture = Layer.succeed(
        VoiceCapture.VoiceCapture,
        VoiceCapture.VoiceCapture.of({
          getStatus: Effect.succeed({
            platformSupported: true,
            pwRecordAvailable: true,
            pipewireSocketPresent: true,
            micTestSupported: true,
            activeCaptureId: null,
            devices: [],
            issues: [],
          }),
          startCapture: () =>
            Effect.gen(function* () {
              const id = String(++starts);
              if (id === "1") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(teardownStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(allowExit)),
                  ),
                );
              }
              return {
                captureId: id,
                startedAtMs: 0,
                levels: Stream.never,
                pcmChunks: Stream.never,
                result: Effect.never,
              };
            }),
          stopCapture: () => Effect.succeed({ stopping: false }),
          cancelCapture: () => Effect.succeed({ cancelled: false }),
        }),
      );
      const { session, owner } = yield* setup(false, 200, { capture: slowExitCapture });
      const firstReady = yield* Deferred.make<void>();
      const first = yield* session.captureSession(owner, { mode: "test_mic" }).pipe(
        Stream.tap((event) =>
          event.type === "ready" ? Deferred.succeed(firstReady, undefined) : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(firstReady);
      const interrupting = yield* Fiber.interrupt(first).pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted);

      const secondReady = yield* Deferred.make<string>();
      const second = yield* session.captureSession(owner, { mode: "test_mic" }).pipe(
        Stream.tap((event) =>
          event.type === "ready" ? Deferred.succeed(secondReady, event.captureId) : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(allowExit, undefined);
      yield* Fiber.join(interrupting);
      expect(yield* Deferred.await(secondReady)).toBe("2");
      yield* Fiber.interrupt(second);
    }),
);

it.effect("replaces only retired voice values when loading saved settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const load = (voice: unknown) =>
      fs
        .writeFileString(settingsPath, JSON.stringify({ themePreference: "obsidian", voice }))
        .pipe(Effect.andThen(ServerSettings.readServerSettingsFromDisk));
    const retired = yield* load({
      enabled: true,
      deviceId: "-mic",
      language: "zh_TW",
      maxDurationMs: 60_000,
      local: { baseUrl: "http://localhost:0", model: "whisper\u200b-large" },
      cleanup: { enabled: true, modelSelection: cleanup.modelSelection },
    });
    expect(retired.themePreference).toBe("obsidian");
    expect(retired.voice).toMatchObject({
      enabled: true,
      deviceId: null,
      language: "auto",
      maxDurationMs: 60_000,
      local: { baseUrl: "http://127.0.0.1:8000", model: "large-v3-turbo" },
      cleanup: { enabled: false, modelSelection: cleanup.modelSelection },
    });
    const valid = {
      deviceId: "alsa_input.usb-mic",
      language: "sr-Latn",
      local: { baseUrl: "http://[::1]:9000/stt", model: "mistralai/Voxtral-Mini-4B-Realtime-2602" },
    };
    expect((yield* load(valid)).voice).toMatchObject(valid);
    // A URL that was never allowed still rejects the file.
    expect((yield* load({ local: { baseUrl: "http://example.org" } })).themePreference).not.toBe(
      "obsidian",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest("/repo", { prefix: "voice-settings-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const makeModel = (
  slug: string,
  name: string,
  extra: Partial<ServerProviderModel> = {},
): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities: null,
  ...extra,
});

const makeProvider = (
  instanceId: string,
  driver: string,
  displayName: string,
  models: ReadonlyArray<ServerProviderModel>,
  extra: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  displayName,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-30T00:00:00.000Z",
  models,
  slashCommands: [],
  skills: [],
  ...extra,
});

it.effect(
  "includes enabled providers, visible models and team rosters in STT and cleanup hints without rewriting raw text",
  () =>
    Effect.gen(function* () {
      const capturedPrompts: Array<string | undefined> = [];
      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider("codex", "codex", "Codex", [
          makeModel("gpt-6.3-astra", "GPT-6.3 Astra"),
          makeModel("gpt-6.2-sol", "GPT-6.2 Sol"),
          makeModel("gpt-6-luna", "GPT-6 Luna"),
          makeModel("gpt-5.6-terra", "GPT-5.6 Terra", { isLegacy: true }),
        ]),
        makeProvider("claudeAgent", "claudeAgent", "Claude", [
          makeModel("claude-opus-5-6", "Claude Opus 5.6", { isDefault: true }),
          makeModel("claude-sonnet-5-6", "Claude Sonnet 5.6"),
          makeModel("claude-haiku-5-5", "Claude Haiku 5.5"),
        ]),
        makeProvider("antigravity", "antigravity", "Antigravity", [
          makeModel("gemini-4-neon", "Gemini 4 Neon"),
          makeModel("gemini-4-carbon", "Gemini 4 Carbon"),
          makeModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", { isLegacy: true }),
        ]),
        makeProvider(
          "acp-glm",
          "acpRegistry",
          "GLM",
          [
            makeModel("glm-5.4", "GLM-5.4"),
            makeModel("qwen-3.8", "Qwen3.8-Max", { subProvider: "Ready" }),
            makeModel("secret-model", "SecretBackend", { subProvider: "SignedOut" }),
          ],
          {
            subProviders: [{ name: "Ready" }, { name: "SignedOut", unavailableReason: "Sign in" }],
          },
        ),
        makeProvider("grok", "grok", "Grok", [makeModel("grok-4.7", "Grok 4.7")], {
          enabled: false,
          status: "disabled",
        }),
        makeProvider("replay", "replay", "Replay (dev)", [makeModel("replay", "ReplayModel")]),
      ];
      const { session, owner, write, requests, calls } = yield* setup(true, 200, {
        text: "use sol and carbon with council",
        voice: {
          cleanup,
          customWords: [{ term: "WhisperLiveKit" }],
        },
        providers,
        serverSettings: {
          favorites: [{ provider: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" }],
          providerModelPreferences: {
            [ProviderInstanceId.make("codex")]: { hiddenModels: ["gpt-6-luna"], modelOrder: [] },
          },
          teamRosters: [
            {
              id: "council",
              name: "Review Council",
              keywords: ["council"],
              seats: [{ id: "seat-1" }],
            },
          ],
        },
        streamTranscribe: (input) => {
          capturedPrompts.push(input.prompt);
          return Stream.fail(
            new VoiceTranscriptionError({ code: "network_error", detail: "offline" }),
          );
        },
        clean: ({ transcript }) => Effect.succeed({ text: transcript + "." }),
      });

      const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
      const worker = yield* Effect.forkChild(
        session
          .captureSession(owner, {
            deviceId: null,
            projectId: ProjectId.make("project"),
            threadId: ThreadId.make("target"),
          })
          .pipe(
            Stream.tap((event) => Queue.offer(events, event)),
            Stream.runCollect,
          ),
      );
      yield* Queue.take(events);
      yield* write(new Uint8Array([1, 2]));
      yield* session.stopCapture(owner);
      const collected = yield* Fiber.join(worker);

      // Provider, model and roster hints must stay prompt/cleanup-only and never auto-rewrite prose.
      expect(collected).toContainEqual(
        expect.objectContaining({
          type: "completed",
          text: "use sol and carbon with council",
          rawText: "use sol and carbon with council",
        }),
      );
      const expectedPrompt =
        "test, repo, Хоботница, WhisperLiveKit, Codex, Claude, Antigravity, GLM, Gemini, Neon, Opus, council, Review Council, Astra, Sol, Sonnet, Carbon, Qwen, Haiku.";
      expect(capturedPrompts).toEqual([expectedPrompt]);
      const body = requests[0]?.body;
      if (!body || body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
      expect(body.formData.get("prompt")).toBe(expectedPrompt);
      expect(calls[0]).toMatchObject({
        dictionaryTerms: ["Хоботница", "WhisperLiveKit"],
        contextHints: [
          "test",
          "repo",
          "Codex",
          "Claude",
          "Antigravity",
          "GLM",
          "Gemini",
          "Neon",
          "Opus",
          "council",
          "Review Council",
          "Astra",
          "Sol",
          "Sonnet",
          "Carbon",
          "Qwen",
          "Haiku",
        ],
      });
      for (const excluded of ["Grok", "Luna", "Terra", "Hydrogen", "SecretBackend", "Replay"]) {
        expect(expectedPrompt).not.toContain(excluded);
        expect(calls[0]?.contextHints).not.toContain(excluded);
      }
    }),
);

it.effect(
  "keeps explicit dictionary terms ahead of provider hints and honors project overrides",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project");
      const longTerms = Array.from({ length: 18 }, (_, index) => ({
        term: `CustomTerm${String(index).padStart(2, "0")}`,
      }));
      const providers: ReadonlyArray<ServerProvider> = [
        makeProvider("codex", "codex", "Codex", [makeModel("gpt-6.3-astra", "GPT-6.3 Astra")]),
        makeProvider("claudeAgent", "claudeAgent", "Claude", [
          makeModel("claude-opus-5-6", "Claude Opus 5.6", { isDefault: true }),
        ]),
      ];
      const { session, owner, requests, calls } = yield* setup(true, 200, {
        voice: { cleanup, customWords: longTerms },
        providers,
        serverSettings: {
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: {
                [ProviderInstanceId.make("codex")]: { enabled: false },
              },
            },
          },
        },
        clean: ({ transcript }) => Effect.succeed({ text: transcript + "." }),
      });

      const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
      const worker = yield* Effect.forkChild(
        session.captureSession(owner, { deviceId: null, projectId }).pipe(
          Stream.tap((event) => Queue.offer(events, event)),
          Stream.runCollect,
        ),
      );
      yield* Queue.take(events);
      yield* session.stopCapture(owner);
      yield* Fiber.join(worker);

      const body = requests[0]?.body;
      if (!body || body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
      const prompt = String(body.formData.get("prompt") ?? "");
      expect(prompt.length).toBeLessThanOrEqual(320);
      expect(prompt.startsWith("test, repo, Хоботница, CustomTerm00, ")).toBe(true);
      expect(prompt).toContain("CustomTerm17");
      expect(prompt).toContain("Claude");
      expect(prompt).toContain("Opus");
      expect(prompt).not.toContain("Codex");
      expect(prompt).not.toContain("Astra");
      expect(calls[0]?.contextHints).toEqual(["test", "repo", "Claude", "Opus"]);
    }),
);

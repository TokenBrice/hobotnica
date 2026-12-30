import { it, expect } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import { CockpitUiCommandHub, layer as hubLayer } from "../bridge/CockpitUiCommandHub.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import type { TranscriptCleanupInput } from "@hobotnica/provider-core/server/textGeneration";
import {
  type VoiceCaptureSessionEvent,
  type VoiceSettingsPatch,
  type OrchestrationV2AppThread,
  ProjectId,
  ThreadId,
  ProviderInstanceId,
  TextGenerationError,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { makeRecorder } from "./VoiceCapture.testkit.ts";
import * as VoiceSessionService from "./VoiceSessionService.ts";
import * as VoiceTranscription from "./VoiceTranscription.ts";

const setup = Effect.fn("VoiceTest.session")(function* (
  enabled = true,
  status = 200,
  options: {
    voice?: VoiceSettingsPatch;
    clean?: TextGeneration["Service"]["cleanTranscript"];
    branch?: string | null;
    streamTranscribe?: VoiceTranscription.VoiceTranscription["Service"]["streamTranscribe"];
  } = {},
) {
  const recorder = yield* makeRecorder();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(request, Response.json({ text: " Hello " }, { status }));
    }),
  );
  const calls: TranscriptCleanupInput[] = [];
  const entered = yield* Deferred.make<void>();
  const projectId = ProjectId.make("project");
  const settings = yield* Effect.service(ServerSettings.ServerSettingsService).pipe(
    Effect.provide(
      ServerSettings.layerTest({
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
          recorder.layer,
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
          options.streamTranscribe
            ? Layer.mock(VoiceTranscription.VoiceTranscription)({
                transcribe: (input) =>
                  Effect.service(VoiceTranscription.VoiceTranscription).pipe(
                    Effect.provide(
                      VoiceTranscription.layer.pipe(
                        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
                      ),
                    ),
                    Effect.flatMap((svc) => svc.transcribe(input)),
                  ),
                testEndpoint: (input) =>
                  Effect.service(VoiceTranscription.VoiceTranscription).pipe(
                    Effect.provide(
                      VoiceTranscription.layer.pipe(
                        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
                      ),
                    ),
                    Effect.flatMap((svc) => svc.testEndpoint(input)),
                  ),
                streamTranscribe: options.streamTranscribe,
              })
            : VoiceTranscription.layer.pipe(
                Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
              ),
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
  return {
    ...recorder,
    disable: settings
      .updateSettings({ voice: { enabled: false } })
      .pipe(Effect.flatMap((value) => Queue.offer(changes, value))),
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
    expect(events.at(-1)).toMatchObject({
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
    expect(request.body.formData.get("prompt")).toBe("context");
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
    expect((yield* Fiber.join(worker)).at(-1)).toEqual({
      type: "cancelled",
      captureId: ready.captureId,
    });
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

const cleanup = {
  enabled: true,
  consentedAt: "2026-09-01T00:00:00Z",
  correctionCue: "исправка",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "pinned" },
};

it.effect("disabling voice interrupts pending cleanup without delivering text", () =>
  Effect.gen(function* () {
    const { stream, owner, session, next, entered, disable } = yield* setup(true, 200, {
      voice: { cleanup },
      clean: () => Effect.never,
    });
    const worker = yield* Effect.forkChild(Stream.runCollect(stream));
    const { captureId } = yield* next;
    yield* session.stopCapture(owner);
    yield* entered;
    yield* disable;
    const events = yield* Fiber.join(worker);
    expect(events.at(-1)).toEqual({ type: "cancelled", captureId });
    expect(events.some((event) => event.type === "completed")).toBe(false);
    expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
  }),
);

it.effect.each(["skip", "timeout", "failure", "empty"] as const)(
  "returns raw text after cleanup %s",
  (scenario) =>
    Effect.gen(function* () {
      const { stream, owner, session, next, entered } = yield* setup(true, 200, {
        voice: { cleanup, customWords: [{ term: "Ћао", aliases: ["hello"] }] },
        clean: () =>
          scenario === "failure"
            ? Effect.fail(
                new TextGenerationError({ operation: "cleanTranscript", detail: "failed" }),
              )
            : scenario === "empty"
              ? Effect.succeed({ text: " " })
              : Effect.never,
      });
      const worker = yield* Effect.forkChild(Stream.runCollect(stream));
      const { captureId } = yield* next;
      yield* session.stopCapture(owner);
      expect((yield* next).type).toBe("transcribing");
      expect(yield* next).toMatchObject({ type: "cleaning", rawText: "Ћао" });
      yield* entered;
      if (scenario === "skip") {
        expect(yield* session.skipCleanup(Symbol(), captureId!)).toEqual({ skipped: false });
        expect(yield* session.skipCleanup(owner, "wrong")).toEqual({ skipped: false });
        expect(yield* session.skipCleanup(owner, captureId!)).toEqual({ skipped: true });
      }
      if (scenario === "timeout") yield* TestClock.adjust("20 seconds");
      expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({
        text: "Ћао",
        rawText: "Ћао",
        cleaned: false,
      });
      expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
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
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "transcribing" });
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "cleaning" });
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "insertDictation",
        source: "voice_control",
        targetThreadId: ThreadId.make("target"),
        text: "Хоботница!",
        rawText: "Хоботница",
        cleaned: true,
        mode: "append",
      });
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "idle" });
      expect(calls).toMatchObject([
        {
          transcript: "Хоботница",
          language: "sr",
          projectId: "project",
          dictionaryTerms: ["Хоботница", "personal"],
          modelSelection: cleanup.modelSelection,
          correctionCue: "исправка",
        },
      ]);
      const body = requests[0]!.body;
      if (body._tag !== "FormData") return yield* Effect.die("Expected WAV upload");
      expect(body.formData.get("prompt")).toBe("Хоботница, personal, test, repo");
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
      expect(collected.at(-2)?.type).toBe("transcribing");
      expect(collected.at(-1)).toMatchObject({
        type: "completed",
        text: "Хоботница world!",
        rawText: "Хоботница world!",
        cleaned: false,
      });
      expect(capturedPrompts).toEqual(["Хоботница, test, repo, feat/voice-live"]);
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
    expect((yield* Fiber.join(worker)).at(-1)).toMatchObject({ text: "Hello", cleaned: false });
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
    yield* expectPhase("cleaning");
    yield* session.control({ action: "cancel" });
    yield* expectPhase("idle");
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
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "cleaning", captureId });
      expect(yield* session.skipCleanup(owner)).toEqual({ skipped: false });
      expect(yield* session.cancelCapture(owner)).toEqual({ cancelled: false });
      if (action === "skip") {
        expect(yield* session.skipCleanup(owner, captureId)).toEqual({ skipped: true });
        expect(yield* Queue.take(queue)).toMatchObject({
          type: "insertDictation",
          text: "Hello",
          cleaned: false,
        });
      } else {
        expect(yield* session.cancelCapture(owner, captureId)).toEqual({ cancelled: true });
      }
      expect(yield* Queue.take(queue)).toMatchObject({ phase: "idle" });
    }),
);

it.effect("clears the previous window when CLI dictation moves to a newly focused owner", () =>
  Effect.gen(function* () {
    const { session, hub, owner } = yield* setup();
    const first = yield* hub
      .subscribe({ ownerConnection: owner, windowId: "first", focused: true })
      .pipe(Stream.toQueue({ capacity: 6 }));
    yield* session.control({ action: "start" });
    expect(yield* Queue.take(first)).toMatchObject({ phase: "recording" });
    const second = yield* hub
      .subscribe({ ownerConnection: Symbol(), focused: true })
      .pipe(Stream.toQueue({ capacity: 6 }));
    yield* TestClock.adjust(0);
    yield* session.control({ action: "stop" });
    expect(yield* Queue.take(second)).toMatchObject({ phase: "transcribing" });
    expect(yield* Queue.take(second)).toMatchObject({ type: "insertDictation" });
    expect(yield* Queue.take(second)).toMatchObject({ phase: "idle" });
    yield* hub.markWindowPresence(owner, { windowId: "first", visible: true, focused: true });
    yield* hub.dispatchFocus({ type: "focus", threadId: ThreadId.make("target"), issuedAtMs: 0 });
    expect(yield* Queue.take(first)).toMatchObject({ phase: "idle" });
    expect(yield* Queue.take(first)).toMatchObject({ type: "focus" });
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
      expect(yield* Queue.take(queue)).toMatchObject({
        type: "voiceStateChanged",
        phase: "recording",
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
        captureId: null,
      });
      expect(requests).toEqual([]);
    }),
);

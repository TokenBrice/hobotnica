import { it, expect } from "@effect/vitest";
import type { VoiceCaptureSessionEvent } from "@hobotnica/contracts";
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

const setup = Effect.fn("VoiceTest.session")(function* (enabled = true, status = 200) {
  const recorder = yield* makeRecorder();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(request, Response.json({ text: " Hello " }, { status }));
    }),
  );
  const session = yield* Effect.service(VoiceSessionService.VoiceSessionService).pipe(
    Effect.provide(
      VoiceSessionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            recorder.layer,
            VoiceTranscription.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
            ServerSettings.layerTest({
              voice: {
                enabled,
                deviceId: "mic",
                language: "sr",
                local: { baseUrl: "http://localhost:8888", model: "whisper" },
              },
            }),
          ),
        ),
      ),
    ),
  );
  const owner = Symbol();
  const events = yield* Queue.unbounded<VoiceCaptureSessionEvent>();
  const stream = session
    .captureSession(owner, { deviceId: null, draftContext: "context" })
    .pipe(Stream.tap((event) => Queue.offer(events, event)));
  return { ...recorder, session, owner, stream, requests, next: Queue.take(events) };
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

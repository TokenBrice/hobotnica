import { it, expect } from "@effect/vitest";
import { VOICE_DEFAULT_BASE_URL, VOICE_DEFAULT_MODEL } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as VoiceTranscription from "./VoiceTranscription.ts";

class FakeRealtimeSocket implements Socket.WebSocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<
    string,
    Set<{ listener: (event: Socket.WebSocketEvent) => void; once?: boolean }>
  >();

  private readonly onSend?: (payload: Record<string, unknown>, socket: FakeRealtimeSocket) => void;
  private readonly onOpen?: (socket: FakeRealtimeSocket) => void;

  constructor(
    url: string,
    onSend?: (payload: Record<string, unknown>, socket: FakeRealtimeSocket) => void,
    onOpen?: (socket: FakeRealtimeSocket) => void,
  ) {
    this.url = url;
    if (onSend) this.onSend = onSend;
    if (onOpen) this.onOpen = onOpen;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.emit("open", {});
      this.onOpen?.(this);
    });
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
    options?: { readonly once?: boolean },
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add({ listener, ...(options?.once ? { once: true } : {}) });
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
  ): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.listener === listener) set.delete(entry);
    }
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  pushJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  pushRaw(data: string): void {
    this.emit("message", { data });
  }

  private emit(type: string, event: Socket.WebSocketEvent): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of Array.from(set)) {
      if (entry.once) set.delete(entry);
      entry.listener(event);
    }
  }
}

const input = {
  baseUrl: VOICE_DEFAULT_BASE_URL + "/stt/",
  language: "auto",
  model: VOICE_DEFAULT_MODEL,
  wavBytes: Uint8Array.of(1, 2),
};
const service = (
  client: HttpClient.HttpClient,
  wsConstructor?: (url: string) => Socket.WebSocketLike,
) => {
  const base = Layer.succeed(HttpClient.HttpClient, client);
  const deps = wsConstructor
    ? Layer.merge(base, Layer.succeed(Socket.WebSocketConstructor, wsConstructor))
    : base;
  return Effect.service(VoiceTranscription.VoiceTranscription).pipe(
    Effect.provide(VoiceTranscription.layer.pipe(Layer.provide(deps))),
  );
};

it.effect.each(["auto", " ", "sr"])("sends WAV multipart with language %s", (language) =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
            value: { redirect: "error" },
          });
          expect(yield* HttpClient.TracerPropagationEnabled).toBe(false);
          expect(request.method).toBe("POST");
          expect(request.url).toBe(VOICE_DEFAULT_BASE_URL + "/stt/v1/audio/transcriptions");
          if (request.body._tag !== "FormData") return yield* Effect.die("Expected multipart data");
          const form = request.body.formData;
          expect(form.get("file")).toMatchObject({
            name: "recording.wav",
            type: "audio/wav",
            size: 2,
          });
          expect(form.get("model")).toBe(input.model);
          expect(form.get("response_format")).toBe("json");
          expect(form.get("language")).toBe(language === "sr" ? "sr" : null);
          expect(form.get("prompt")).toBe(language === "sr" ? "context" : null);
          return HttpClientResponse.fromWeb(request, Response.json({ text: "  hi " }));
        }),
      ),
    );
    expect(
      yield* speech.transcribe({
        ...input,
        language,
        prompt: language === "sr" ? "context" : "  ",
      }),
    ).toEqual({ text: "hi" });
  }),
);

it.effect("rejects unsafe endpoints before dispatching either request", () =>
  Effect.gen(function* () {
    const speech = yield* service(HttpClient.make(() => Effect.die("Unexpected network request")));
    for (const baseUrl of [
      "http://localhost?q",
      "http://localhost#fragment",
      "http://user@localhost",
      "http://0.0.0.0",
      "http://[::]",
      "http://example.org",
    ]) {
      expect((yield* Effect.flip(speech.transcribe({ ...input, baseUrl }))).code).toBe(
        "invalid_endpoint",
      );
      expect((yield* speech.testEndpoint({ baseUrl })).ok).toBe(false);
    }
  }),
);

it.effect.each([
  [302, "{}", "http_error"],
  [500, "{}", "http_error"],
  [200, "{", "invalid_response"],
  [200, '{"text":1}', "invalid_response"],
  [200, '{"text":" "}', "empty_transcript"],
] as const)("maps status %i and body %s", ([status, body, code]) =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status }))),
      ),
    );
    expect((yield* Effect.flip(speech.transcribe(input))).code).toBe(code);
  }),
);

it.effect(
  "rejects a chunked transcript above the byte limit even with a small character count",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"text":"'));
          const chunk = encoder.encode("ћ".repeat(256 * 1024));
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body))),
        ),
      );
      expect((yield* Effect.flip(speech.transcribe(input))).code).toBe("invalid_response");
    }),
);

it.effect("bounds transcription and endpoint probes independently", () =>
  Effect.gen(function* () {
    const speech = yield* service(HttpClient.make(() => Effect.never));
    const transcription = yield* Effect.forkChild(Effect.flip(speech.transcribe(input)));
    const probe = yield* Effect.forkChild(speech.testEndpoint(input));
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(probe)).toMatchObject({ ok: false, latencyMs: 5000 });
    yield* TestClock.adjust("115 seconds");
    expect((yield* Fiber.join(transcription)).code).toBe("timeout");
  }),
);

it.effect.each([200, 302, 404])(
  "probes models with status %i, falling back only on 404",
  (status) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const speech = yield* service(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
              value: { redirect: "error" },
            });
            expect(yield* HttpClient.TracerPropagationEnabled).toBe(false);
            expect(request.method).toBe("GET");
            paths.push(new URL(request.url).pathname);
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: paths.length === 1 ? status : 200 }),
            );
          }),
        ),
      );
      expect((yield* speech.testEndpoint(input)).ok).toBe(status !== 302);
      expect(paths).toEqual(
        status === 404 ? ["/stt/v1/models", "/stt/health"] : ["/stt/v1/models"],
      );
    }),
);

it.effect("reports an unreachable service without leaking the transport error", () =>
  Effect.gen(function* () {
    const speech = yield* service(
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        ),
      ),
    );
    expect((yield* speech.testEndpoint(input)).ok).toBe(false);
    expect((yield* Effect.flip(speech.transcribe(input))).code).toBe("network_error");
  }),
);

it.effect("streams PCM over vLLM /v1/realtime dialect and emits live partials and final text", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    let appendCount = 0;
    const speech = yield* service(
      HttpClient.make(() => Effect.die("Unexpected HTTP call")),
      (url) => {
        fake = new FakeRealtimeSocket(
          url,
          (payload, sock) => {
            if (payload.type === "input_audio_buffer.append") {
              appendCount += 1;
              sock.pushJson({
                type: "transcription.delta",
                delta: appendCount === 1 ? "Hel" : "lo world",
              });
            }
            if (payload.type === "input_audio_buffer.commit" && payload.final === true) {
              sock.pushJson({ type: "transcription.done", text: "Hello world!" });
            }
          },
          (sock) => {
            sock.pushJson({ type: "session.created", id: "sess-1" });
          },
        );
        return fake;
      },
    );
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL + "/stt/",
        model: VOICE_DEFAULT_MODEL,
        language: "en",
        prompt: "Hobotnica",
        pcmChunks: Stream.make(new Uint8Array(1600), new Uint8Array(2000)),
      }),
    );
    expect(fake?.url).toBe("ws://127.0.0.1:8000/stt/v1/realtime?intent=transcription");
    expect(fake?.sent[0]).toEqual({ type: "session.update", model: VOICE_DEFAULT_MODEL });
    expect(fake?.sent[1]).toEqual({ type: "input_audio_buffer.commit" });
    const appends = fake?.sent.filter((frame) => frame.type === "input_audio_buffer.append") ?? [];
    expect(appends).toHaveLength(2);
    expect(Buffer.from(String(appends[0]?.audio), "base64").byteLength).toBe(3200);
    expect(Buffer.from(String(appends[1]?.audio), "base64").byteLength).toBe(400);
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit", final: true });
    expect(events).toEqual([
      { type: "partial", text: "Hel" },
      { type: "partial", text: "Hello world" },
      { type: "final", text: "Hello world!" },
    ]);
  }),
);

it.effect("streams PCM over OpenAI / Speaches / WhisperLiveKit /v1/realtime dialect", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    const speech = yield* service(
      HttpClient.make(() => Effect.die("Unexpected HTTP call")),
      (url) => {
        fake = new FakeRealtimeSocket(
          url,
          (payload, sock) => {
            if (payload.type === "input_audio_buffer.append") {
              sock.pushJson({
                type: "conversation.item.input_audio_transcription.delta",
                delta: "Fix",
              });
              sock.pushJson({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: "Fix the bug.",
              });
              sock.pushJson({
                type: "conversation.item.input_audio_transcription.delta",
                delta: "Now",
              });
            }
            if (payload.type === "input_audio_buffer.commit") {
              sock.pushJson({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: "Now please.",
              });
            }
          },
          (sock) => {
            sock.pushJson({ type: "session.created", session: { id: "oa-1" } });
          },
        );
        return fake;
      },
    );
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL,
        model: "large-v3-turbo",
        language: "fr",
        prompt: "Effect.fn, hobotnica",
        pcmChunks: Stream.make(new Uint8Array(640)),
      }),
    );
    expect(fake?.sent[0]).toEqual({
      type: "session.update",
      session: {
        input_audio_format: "pcm16",
        input_audio_transcription: {
          model: "large-v3-turbo",
          language: "fr",
          prompt: "Effect.fn, hobotnica",
        },
        turn_detection: null,
      },
    });
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit" });
    expect(events).toEqual([
      { type: "partial", text: "Fix" },
      { type: "partial", text: "Fix the bug." },
      { type: "partial", text: "Fix the bug. Now" },
      { type: "final", text: "Fix the bug. Now please." },
    ]);
  }),
);

it.effect("uses 16 kHz top-level session.update with language and prompt for WhisperLiveKit", () =>
  Effect.gen(function* () {
    let fake: FakeRealtimeSocket | undefined;
    const speech = yield* service(
      HttpClient.make(() => Effect.die("Unexpected HTTP call")),
      (url) => {
        fake = new FakeRealtimeSocket(
          url,
          (payload, sock) => {
            if (payload.type === "input_audio_buffer.append") {
              sock.pushJson({ type: "transcription.delta", delta: "Live " });
            }
            if (payload.type === "input_audio_buffer.commit" && payload.final === true) {
              sock.pushJson({ type: "transcription.done", text: "Live text" });
            }
          },
          (sock) => {
            sock.pushJson({
              type: "session.created",
              id: "sess_wlk_1",
              created: 1700000000,
              session: {
                type: "transcription",
                object: "realtime.transcription_session",
                id: "sess_wlk_1",
              },
            });
          },
        );
        return fake;
      },
    );
    const events = yield* Stream.runCollect(
      speech.streamTranscribe({
        baseUrl: VOICE_DEFAULT_BASE_URL,
        model: "large-v3-turbo",
        language: "en",
        prompt: "Hobotnica, Effect.fn",
        pcmChunks: Stream.make(new Uint8Array(640)),
      }),
    );
    expect(fake?.sent[0]).toEqual({
      type: "session.update",
      model: "large-v3-turbo",
      language: "en",
      prompt: "Hobotnica, Effect.fn",
    });
    expect(fake?.sent[1]).toEqual({ type: "input_audio_buffer.commit" });
    expect(fake?.sent.at(-1)).toEqual({ type: "input_audio_buffer.commit", final: true });
    expect(events).toEqual([
      { type: "partial", text: "Live" },
      { type: "final", text: "Live text" },
    ]);
  }),
);

it.effect("rejects non-loopback realtime URLs and times out stalled post-commit responses", () =>
  Effect.gen(function* () {
    const committed = Promise.withResolvers<void>();
    const speech = yield* service(
      HttpClient.make(() => Effect.die("Unexpected HTTP call")),
      (url) =>
        new FakeRealtimeSocket(
          url,
          (payload) => {
            if (payload.type === "input_audio_buffer.commit" && payload.final === true) {
              committed.resolve();
            }
          },
          (sock) => {
            sock.pushJson({ type: "session.created", id: "sess-timeout" });
          },
        ),
    );
    expect(
      (yield* Effect.flip(
        Stream.runDrain(
          speech.streamTranscribe({
            baseUrl: "http://example.org",
            model: VOICE_DEFAULT_MODEL,
            language: "en",
            pcmChunks: Stream.empty,
          }),
        ),
      )).code,
    ).toBe("invalid_endpoint");

    const stalled = yield* Effect.forkChild(
      Effect.flip(
        Stream.runDrain(
          speech.streamTranscribe({
            baseUrl: VOICE_DEFAULT_BASE_URL,
            model: VOICE_DEFAULT_MODEL,
            language: "en",
            pcmChunks: Stream.make(new Uint8Array(4)),
          }),
        ),
      ),
    );
    yield* Effect.promise(() => committed.promise);
    yield* TestClock.adjust("30 seconds");
    expect((yield* Fiber.join(stalled)).code).toBe("timeout");
  }),
);

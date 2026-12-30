import { expect, it } from "@effect/vitest";
import { VOICE_PCM_MAX_BYTES } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as VoiceCapture from "./VoiceCapture.ts";
import { makeRecorder } from "./VoiceCapture.testkit.ts";
import { encodePcm16Wav } from "./wav.ts";

const ownerConnection = Symbol();
const input = { ownerConnection, deviceId: "mic", maxDurationMs: 5000 };
const setup = Effect.fn("VoiceTest.setup")(function* (
  options?: Parameters<typeof makeRecorder>[0],
) {
  const recorder = yield* makeRecorder(options);
  const capture = yield* Effect.service(VoiceCapture.VoiceCapture).pipe(
    Effect.provide(recorder.layer),
  );
  return { ...recorder, capture };
});

it.effect("captures raw PCM as WAV and isolates the single slot by owner and ID", () =>
  Effect.gen(function* () {
    const { capture, commands, write, signals } = yield* setup();
    const handle = yield* capture.startCapture(input);
    expect(commands[0]).toMatchObject({
      command: "/tools/pw-record",
      args: [
        "--format",
        "s16",
        "--rate",
        "16000",
        "--channels",
        "1",
        "--raw",
        "--target",
        "mic",
        "-",
      ],
      options: { shell: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    });
    expect((yield* Effect.flip(capture.startCapture(input))).code).toBe("busy");
    expect((yield* capture.getStatus).activeCaptureId).toBe(handle.captureId);
    expect(yield* capture.stopCapture(Symbol(), handle.captureId)).toEqual({ stopping: false });
    expect(yield* capture.cancelCapture(Symbol(), handle.captureId)).toEqual({ cancelled: false });
    expect(yield* capture.cancelCapture(ownerConnection, "wrong")).toEqual({ cancelled: false });
    const pcm = Uint8Array.of(0, 128, 0, 64);
    const collectedChunks = yield* Effect.forkChild(Stream.runCollect(handle.pcmChunks));
    yield* write(pcm.subarray(0, 1));
    yield* write(pcm.subarray(1));
    expect(yield* capture.stopCapture(ownerConnection, handle.captureId)).toEqual({
      stopping: true,
    });
    expect(yield* handle.result).toEqual({
      wavBytes: encodePcm16Wav(pcm),
      durationMs: 0,
      truncatedByCap: false,
    });
    const chunks = yield* Fiber.join(collectedChunks);
    expect(chunks.every((chunk) => chunk.byteLength > 0 && chunk.byteLength % 2 === 0)).toBe(true);
    expect(Array.from(Buffer.concat(chunks))).toEqual(Array.from(pcm));
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

it.effect("throttles at 50 ms and slides past a stalled level consumer", () =>
  Effect.gen(function* () {
    const { capture, write } = yield* setup();
    const handle = yield* capture.startCapture(input);
    for (let frame = 0; frame < 20; frame++) {
      yield* write(Uint8Array.of(0, 128));
      yield* TestClock.adjust("49 millis");
      yield* write(Uint8Array.of(0, 0));
      yield* TestClock.adjust("1 millis");
    }
    yield* capture.stopCapture(ownerConnection);
    const frames = yield* Stream.runCollect(handle.levels);
    expect(frames.map((level) => level.elapsedMs)).toEqual(
      Array.from({ length: 16 }, (_, i) => (i + 4) * 50),
    );
    expect(frames.every((level) => level.peak === 1 && level.rms === 1)).toBe(true);
    expect((yield* handle.result)?.wavBytes.length).toBe(44 + 80);
  }),
);

it.effect("limits recording bytes even when a chunk crosses the cap", () =>
  Effect.gen(function* () {
    const { capture, write } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* write(new Uint8Array(VOICE_PCM_MAX_BYTES + 4));
    const result = yield* handle.result;
    expect(result?.truncatedByCap).toBe(true);
    expect(result?.wavBytes.byteLength).toBe(VOICE_PCM_MAX_BYTES + 44);
  }),
);

it.effect("stops on the duration cap even without microphone data", () =>
  Effect.gen(function* () {
    const { capture } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* TestClock.adjust("5 seconds");
    expect(yield* handle.result).toMatchObject({ durationMs: 5000, truncatedByCap: true });
  }),
);

it.effect("escalates cancellation to SIGKILL when SIGTERM does not return", () =>
  Effect.gen(function* () {
    const { capture, signals } = yield* setup({ stubborn: true });
    const handle = yield* capture.startCapture(input);
    expect(yield* capture.cancelCapture(ownerConnection)).toEqual({ cancelled: true });
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(signals)).toBe("SIGKILL");
    expect(yield* handle.result).toBeNull();
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

it.effect("tears down on scope close without a stop request", () =>
  Effect.gen(function* () {
    const { capture, signals } = yield* setup();
    yield* Effect.scoped(capture.startCapture(input));
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

it.effect("fails cleanly on unexpected EOF", () =>
  Effect.gen(function* () {
    const { capture, close } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* close;
    expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

it.effect("rejects unsafe targets without spawning", () =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup();
    for (const deviceId of ["-bad", "foo\nbar", "x".repeat(257)]) {
      expect((yield* Effect.flip(capture.startCapture({ ...input, deviceId }))).code).toBe(
        "invalid_device",
      );
    }
    expect(commands).toEqual([]);
  }),
);

it.effect("checks platform, executable bits and socket, and lists available devices", () =>
  Effect.gen(function* () {
    const { capture } = yield* setup();
    expect(yield* capture.getStatus).toEqual({
      platformSupported: true,
      pwRecordAvailable: true,
      pipewireSocketPresent: true,
      activeCaptureId: null,
      devices: [{ id: "mic", label: "mic" }],
      issues: [],
    });
    const missing = yield* setup({ missing: true });
    expect((yield* missing.capture.getStatus).issues.map((issue) => issue.code)).toEqual([
      "pw_record_missing",
      "pipewire_unavailable",
    ]);
    expect((yield* Effect.flip(missing.capture.startCapture(input))).code).toBe(
      "pw_record_missing",
    );
    const mac = yield* setup({ platform: "darwin" });
    expect((yield* Effect.flip(mac.capture.startCapture(input))).code).toBe("unsupported_platform");
    expect(mac.commands).toEqual([]);
  }),
);

it.effect("treats a slow device probe as optional", () =>
  Effect.gen(function* () {
    const { capture } = yield* setup({ slowDevices: true });
    const status = yield* Effect.forkChild(capture.getStatus);
    yield* TestClock.adjust("2 seconds");
    expect((yield* Fiber.join(status)).devices).toEqual([]);
  }),
);

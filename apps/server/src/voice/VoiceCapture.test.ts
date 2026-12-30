import { expect, it } from "@effect/vitest";
import { VOICE_PCM_MAX_BYTES } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as VoiceCapture from "./VoiceCapture.ts";
import { makeRecorder } from "./VoiceCapture.testkit.ts";
import { encodePcm16Wav } from "./wav.ts";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID(4)));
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
    const { capture, commands, write, signals } = yield* setup({ noInitialAudio: true });
    const starting = yield* Effect.forkChild(capture.startCapture(input));
    const pcm = Uint8Array.of(0, 128, 0, 64);
    yield* write(pcm.subarray(0, 1));
    expect(starting.pollUnsafe()).toBeUndefined();
    yield* write(pcm.subarray(1));
    const handle = yield* Fiber.join(starting);
    expect(isUuid(handle.captureId)).toBe(true);
    expect(commands.at(-1)).toMatchObject({
      command: "/tools/stdbuf",
      args: [
        "-o0",
        "/tools/pw-record",
        "--format",
        "s16",
        "--rate",
        "16000",
        "--channels",
        "1",
        "--quality",
        "10",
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
    const collectedChunks = yield* Effect.forkChild(Stream.runCollect(handle.pcmChunks));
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
    expect(frames.every((level) => level.peak === 1 && level.rms === Math.sqrt(0.5))).toBe(true);
    expect((yield* handle.result)?.wavBytes.length).toBe(44 + 82);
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

it.effect("caps by elapsed time but measures duration from complete samples", () =>
  Effect.gen(function* () {
    const { capture, write } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* write(new Uint8Array(3213));
    yield* TestClock.adjust("5 seconds");
    const result = yield* handle.result;
    expect(result).toMatchObject({ durationMs: 100, truncatedByCap: true });
    expect(result?.wavBytes.length).toBe(44 + 3214);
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
    const { capture, close, write } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* write(new Uint8Array(3197));
    yield* close;
    expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

const encode = (text: string) => new TextEncoder().encode(text);
const processError = (method: string) =>
  PlatformError.systemError({ _tag: "Unknown", module: "ChildProcess", method });
const withLogs = <A, E, R>(body: (logs: ReadonlyArray<unknown>) => Effect.Effect<A, E, R>) => {
  const logs: unknown[] = [];
  const logger = Logger.make(({ message, logLevel }) => {
    logs.push([logLevel, message]);
  });
  return body(logs).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
};
const stderrWarning = (captureId: string, stderr: string) => [
  "Warn",
  ["voice.capture.stderr", { captureId, stderr }],
];

it.effect("logs a sanitized stderr snippet when the recorder exits unexpectedly", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, close } = yield* setup({
        stderr: [
          encode("\u001b[31merror:\u001b[0m pw_context"),
          encode("\u202e_connect() failed\n"),
        ],
      });
      const handle = yield* capture.startCapture(input);
      yield* close;
      expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
      expect(logs).toEqual([stderrWarning(handle.captureId, "error: pw_context_connect() failed")]);
    }),
  ),
);

it.effect("keeps only the latest 256 bytes of stderr when reading audio fails", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, close } = yield* setup({
        stderr: [encode("old".repeat(1000)), encode("é".repeat(200)), encode("last")],
        stdoutError: processError("stdout"),
      });
      const handle = yield* capture.startCapture(input);
      yield* close;
      expect(yield* Effect.flip(handle.result)).toMatchObject({
        code: "capture_failed",
        detail: "Could not read microphone audio.",
      });
      expect(logs).toEqual([stderrWarning(handle.captureId, `${"é".repeat(126)}last`)]);
    }),
  ),
);

it.effect("reports a failure even when stderr never closes", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, close, signals } = yield* setup({
        stderr: [encode("stuck")],
        stderrStaysOpen: true,
      });
      const handle = yield* capture.startCapture(input);
      yield* close;
      expect(yield* Queue.take(signals)).toBe("SIGTERM");
      yield* TestClock.adjust("250 millis");
      expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
      expect(logs).toEqual([stderrWarning(handle.captureId, "stuck")]);
    }),
  ),
);

it.effect("does not log stderr for a stop, a cancel, or a silent failure", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const noisy = yield* setup({ stderr: [encode("harmless warning")] });
      const stopped = yield* noisy.capture.startCapture(input);
      yield* noisy.write(Uint8Array.of(0, 0));
      yield* noisy.capture.stopCapture(ownerConnection);
      expect(yield* stopped.result).not.toBeNull();

      const cancelling = yield* setup({ stderr: [encode("harmless warning")] });
      const cancelled = yield* cancelling.capture.startCapture(input);
      yield* cancelling.capture.cancelCapture(ownerConnection);
      expect(yield* cancelled.result).toBeNull();

      const silent = yield* setup({ stderr: [encode("\u001b[0m\n")] });
      const failed = yield* silent.capture.startCapture(input);
      yield* silent.close;
      expect((yield* Effect.flip(failed.result)).code).toBe("capture_failed");
      expect(logs).toEqual([]);
    }),
  ),
);

it.effect("reports a spawn failure and frees the slot", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture } = yield* setup({ spawnError: processError("spawn") });
      expect((yield* Effect.flip(capture.startCapture(input))).code).toBe("spawn_failed");
      expect((yield* capture.getStatus).activeCaptureId).toBeNull();
      expect(logs).toEqual([]);
    }),
  ),
);

it.effect("redacts device IDs and filesystem paths from failure stderr logs", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, close } = yield* setup({
        noPactl: true,
        stderr: [
          encode(
            "pw-record: cannot open alsa_input.usb-Razer_Kraken-00 at /run/user/1000/pipewire-0\n",
          ),
        ],
      });
      const handle = yield* capture.startCapture({ ...input, deviceId: "my-custom-mic" });
      yield* close;
      expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
      expect(logs).toEqual([
        stderrWarning(handle.captureId, "pw-record: cannot open <device> at <path>"),
      ]);
    }),
  ),
);

it.effect("rejects unsafe targets without spawning", () =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup();
    for (const deviceId of ["-bad", "foo\nbar", "foo\u200bbar", "x".repeat(257)]) {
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
      micTestSupported: true,
      activeCaptureId: null,
      devices: [{ id: "mic", label: "Microphone", isDefault: true }],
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

it.effect("uses the entire level window, including samples split between chunks", () =>
  Effect.gen(function* () {
    const { capture, write } = yield* setup();
    const handle = yield* capture.startCapture(input);
    yield* write(Uint8Array.of(0, 64));
    yield* write(Uint8Array.of(0));
    yield* write(Uint8Array.of(128, 0, 0));
    yield* TestClock.adjust("50 millis");
    yield* write(Uint8Array.of(0, 0));
    yield* TestClock.adjust("50 millis");
    yield* write(Uint8Array.of(0, 0));
    yield* capture.stopCapture(ownerConnection);
    const frames = yield* Stream.runCollect(handle.levels);
    expect(frames[1]).toMatchObject({ peak: 1, rms: Math.sqrt(1 / 3) });
    expect(frames[2]).toMatchObject({ peak: 0, rms: 0 });
  }),
);

it.effect("fails startup after three seconds without a full sample and frees the slot", () =>
  Effect.gen(function* () {
    const { capture, write, signals } = yield* setup({ noInitialAudio: true });
    const starting = yield* Effect.forkChild(Effect.flip(capture.startCapture(input)));
    yield* write(Uint8Array.of(1));
    yield* TestClock.adjust("2999 millis");
    expect(starting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(starting)).toMatchObject({
      code: "capture_failed",
      detail: "Microphone produced no audio.",
    });
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    expect((yield* capture.getStatus).activeCaptureId).toBeNull();
  }),
);

it.effect("reports a reader failure before the first sample without waiting for the watchdog", () =>
  Effect.gen(function* () {
    const { capture, close } = yield* setup({
      noInitialAudio: true,
      stdoutError: processError("stdout"),
    });
    yield* close;
    expect(yield* Effect.flip(capture.startCapture(input))).toMatchObject({
      code: "capture_failed",
      detail: "Could not read microphone audio.",
    });
  }),
);

it.effect("rejects a stop before the first sample", () =>
  Effect.gen(function* () {
    const { capture, write } = yield* setup({ noInitialAudio: true });
    const starting = yield* Effect.forkChild(Effect.flip(capture.startCapture(input)));
    yield* write(Uint8Array.of(1));
    expect(yield* capture.stopCapture(ownerConnection)).toEqual({ stopping: true });
    expect((yield* Fiber.join(starting)).code).toBe("capture_failed");
  }),
);

it.effect("salvages 100 ms on unexpected EOF and sanitizes the warning", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, write, close } = yield* setup({
        stderr: [encode("lost mic at /tmp/audio")],
      });
      const handle = yield* capture.startCapture(input);
      const pcm = new Uint8Array(3201);
      pcm[3199] = 42;
      yield* write(pcm.subarray(2));
      yield* close;
      expect(yield* handle.result).toEqual({
        durationMs: 100,
        truncatedByCap: true,
        wavBytes: encodePcm16Wav(pcm),
      });
      expect(logs).toEqual([stderrWarning(handle.captureId, "lost <device> at <path>")]);
    }),
  ),
);

it.effect("fails instead of salvaging a reader error after stop", () =>
  withLogs((logs) =>
    Effect.gen(function* () {
      const { capture, write } = yield* setup({
        stdoutError: processError("stdout"),
        stderr: [encode("read error")],
      });
      const handle = yield* capture.startCapture(input);
      yield* write(new Uint8Array(3200));
      yield* capture.stopCapture(ownerConnection);
      expect(yield* Effect.flip(handle.result)).toMatchObject({
        code: "capture_failed",
        detail: "Could not read microphone audio.",
      });
      expect(logs).toEqual([stderrWarning(handle.captureId, "read error")]);
    }),
  ),
);

it.effect("fails when stopping the recorder requires SIGKILL", () =>
  Effect.gen(function* () {
    const { capture, signals } = yield* setup({ stubborn: true });
    const handle = yield* capture.startCapture(input);
    yield* capture.stopCapture(ownerConnection);
    expect(yield* Queue.take(signals)).toBe("SIGTERM");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(signals)).toBe("SIGKILL");
    expect((yield* Effect.flip(handle.result)).code).toBe("capture_failed");
  }),
);

it.effect("filters monitors and rejects a device missing from a populated source list", () =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup({
      sourcesJson: JSON.stringify([
        { name: "other", description: "" },
        { name: "mic", description: "USB Microphone" },
        { name: "output.monitor" },
        { name: "loopback", monitor_source: 1 },
        { name: "sink", description: "Monitor of Built-in Audio" },
        { name: "speaker", properties: { "device.class": "monitor" } },
      ]),
    });
    expect((yield* capture.getStatus).devices).toEqual([
      { id: "other", label: "other" },
      { id: "mic", label: "USB Microphone", isDefault: true },
    ]);
    expect((yield* Effect.flip(capture.startCapture({ ...input, deviceId: "gone" }))).code).toBe(
      "invalid_device",
    );
    expect(commands.every(({ command }) => command === "/tools/pactl")).toBe(true);
  }),
);

it.effect("keeps real PipeWire microphones, which report an empty monitor source", () =>
  Effect.gen(function* () {
    const source = (name: string, description: string, monitor_source: string, kind: string) => ({
      index: 57,
      state: "SUSPENDED",
      name,
      description,
      driver: "PipeWire",
      sample_specification: "s32le 2ch 48000Hz",
      mute: false,
      monitor_source,
      latency: { actual: 0, configured: 0 },
      properties: { "device.class": kind, "media.class": "Audio/Source" },
      active_port: null,
      formats: ["pcm"],
    });
    const { capture } = yield* setup({
      defaultSource: "alsa_input.usb-mic\n",
      sourcesJson: JSON.stringify([
        source("alsa_output.pci", "Monitor of Built-in Audio", "", "sound"),
        source("alsa_output.usb", "Speakers", "alsa_output.usb", "sound"),
        source("alsa_input.usb-mic", "USB Microphone", "", "sound"),
        source("alsa_input.usb-display", "Studio Monitor Mic", "", "sound"),
        source("alsa_input.pci", "Built-in Audio", "n/a", "sound"),
      ]),
    });
    expect((yield* capture.getStatus).devices).toEqual([
      { id: "alsa_input.usb-mic", label: "USB Microphone", isDefault: true },
      { id: "alsa_input.usb-display", label: "Studio Monitor Mic" },
      { id: "alsa_input.pci", label: "Built-in Audio" },
    ]);
  }),
);

it.effect.each([
  ["only monitors exist", "alsa_output.pci.monitor"],
  ["there are no sources", "custom"],
] as const)("rejects an explicit target when %s", ([scenario, deviceId]) =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup({
      sourcesJson: JSON.stringify(
        scenario === "only monitors exist"
          ? [{ name: deviceId, description: "Monitor of Built-in Audio", monitor_source: "pci" }]
          : [],
      ),
    });
    expect((yield* capture.getStatus).devices).toEqual([]);
    expect((yield* Effect.flip(capture.startCapture({ ...input, deviceId }))).code).toBe(
      "invalid_device",
    );
    expect(commands.every(({ command }) => command === "/tools/pactl")).toBe(true);
  }),
);

it.effect("falls back to short sources on invalid JSON and still marks the default", () =>
  Effect.gen(function* () {
    const { capture } = yield* setup({
      sourcesJson: "unrecognized option",
      shortSources: "1\tout.monitor\tPipeWire\n2\tmic\tPipeWire\n",
    });
    expect((yield* capture.getStatus).devices).toEqual([
      { id: "mic", label: "mic", isDefault: true },
    ]);
  }),
);

it.effect("accepts a manual target when device discovery fails", () =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup({ slowDevices: true });
    const starting = yield* Effect.forkChild(
      capture.startCapture({ ...input, deviceId: "custom" }),
    );
    yield* TestClock.adjust("2 seconds");
    const handle = yield* Fiber.join(starting);
    expect(commands.at(-1)?.args).toContain("custom");
    yield* capture.cancelCapture(ownerConnection);
    expect(yield* handle.result).toBeNull();
  }),
);

it.effect("records directly with a manual target if pactl and stdbuf are unavailable", () =>
  Effect.gen(function* () {
    const { capture, commands } = yield* setup({ noPactl: true, noStdbuf: true });
    const handle = yield* capture.startCapture({ ...input, deviceId: "custom" });
    expect(commands).toHaveLength(1);
    expect(commands[0]?.command).toBe("/tools/pw-record");
    expect(commands[0]?.args).toContain("custom");
    expect(commands[0]?.args).toContain("--quality");
    yield* capture.cancelCapture(ownerConnection);
    expect(yield* handle.result).toBeNull();
  }),
);

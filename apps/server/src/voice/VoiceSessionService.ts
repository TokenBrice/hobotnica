import {
  isValidLoopbackSttBaseUrl,
  VoiceCaptureError,
  type VoiceCaptureSessionInput,
  type VoiceCaptureSessionEvent,
  type VoiceTestEndpointInput,
  type VoiceTestEndpointResult,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceCapture from "./VoiceCapture.ts";
import * as VoiceTranscription from "./VoiceTranscription.ts";

export class VoiceSessionService extends Context.Service<
  VoiceSessionService,
  {
    readonly getStatus: VoiceCapture.VoiceCapture["Service"]["getStatus"];
    readonly stopCapture: VoiceCapture.VoiceCapture["Service"]["stopCapture"];
    readonly cancelCapture: VoiceCapture.VoiceCapture["Service"]["cancelCapture"];
    readonly testEndpoint: (
      input: VoiceTestEndpointInput,
    ) => Effect.Effect<VoiceTestEndpointResult>;
    readonly captureSession: (
      ownerConnection: symbol,
      input: VoiceCaptureSessionInput,
    ) => Stream.Stream<VoiceCaptureSessionEvent, VoiceCaptureError>;
  }
>()("hobotnica/voice/VoiceSessionService") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const capture = yield* VoiceCapture.VoiceCapture;
  const speech = yield* VoiceTranscription.VoiceTranscription;
  const testEndpoint = Effect.fn("VoiceSessionService.testEndpoint")(function* (
    input: VoiceTestEndpointInput,
  ) {
    const current = yield* Effect.result(settings.getSettings);
    if (current._tag === "Failure")
      return { ok: false, latencyMs: 0, detail: "Could not load voice settings." };
    return yield* speech.testEndpoint({ ...current.success.voice.local, ...input });
  });
  const start = Effect.fn("VoiceSessionService.captureSession")(function* (
    ownerConnection: symbol,
    input: VoiceCaptureSessionInput,
  ) {
    const { voice } = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VoiceCaptureError({
            code: "capture_failed",
            detail: "Could not load voice settings.",
            cause,
          }),
      ),
    );
    if (!voice.enabled)
      return yield* new VoiceCaptureError({
        code: "voice_disabled",
        detail: "Enable voice in settings to record.",
      });
    if (!isValidLoopbackSttBaseUrl(voice.local.baseUrl)) {
      return Stream.succeed<VoiceCaptureSessionEvent>({
        type: "error",
        captureId: null,
        code: "invalid_endpoint",
        message: "Choose an HTTP or HTTPS loopback URL.",
      });
    }
    const { maxDurationMs } = voice;
    const { captureId, startedAtMs, levels, result } = yield* capture.startCapture({
      ownerConnection,
      deviceId: input.deviceId === undefined ? voice.deviceId : input.deviceId,
      maxDurationMs,
    });
    const ready = Stream.succeed<VoiceCaptureSessionEvent>({
      type: "ready",
      captureId,
      startedAtMs,
      maxDurationMs,
    });
    const finish = Stream.unwrap(
      Effect.map(result, (recording) => {
        if (!recording)
          return Stream.succeed<VoiceCaptureSessionEvent>({ type: "cancelled", captureId });
        const { wavBytes, ...timing } = recording;
        const transcribing = Stream.succeed<VoiceCaptureSessionEvent>({
          type: "transcribing",
          captureId,
          ...timing,
        });
        const completed = speech
          .transcribe({
            ...voice.local,
            wavBytes,
            language: input.language ?? voice.language,
            ...(input.draftContext === undefined ? {} : { prompt: input.draftContext }),
          })
          .pipe(
            Effect.map(({ text }): VoiceCaptureSessionEvent => ({
              type: "completed",
              captureId,
              text,
              rawText: text,
              cleaned: false,
              ...timing,
            })),
            Stream.fromEffect,
          );
        return Stream.concat(transcribing, completed);
      }),
    ).pipe(
      Stream.catch((error) =>
        Stream.succeed<VoiceCaptureSessionEvent>({
          type: "error",
          captureId,
          code: error.code,
          message: error.detail,
        }),
      ),
    );
    return ready.pipe(Stream.concat(levels), Stream.concat(finish));
  });
  return VoiceSessionService.of({
    getStatus: capture.getStatus,
    stopCapture: capture.stopCapture,
    cancelCapture: capture.cancelCapture,
    testEndpoint,
    captureSession: (ownerConnection, input) => Stream.unwrap(start(ownerConnection, input)),
  });
});

export const layer = Layer.effect(VoiceSessionService, make);

import type { VoiceTranscriptionError } from "@hobotnica/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import {
  increment,
  voiceBatchDuration,
  voiceCleanupDuration,
  voiceCleanupTotal,
  voiceFirstPartialDuration,
  voiceRealtimeFallbacksTotal,
  voiceSessionsTotal,
  voiceStopToFinalDuration,
} from "../observability/Metrics.ts";
import { truncateUtf8Tail } from "../orchestration-v2/storageCaps.ts";

/**
 * Bounded labels and numbers only: these reach logs and metric labels, so never add transcript
 * text, prompts, error details, or paths. `null` means the step did not happen.
 */
export interface VoiceCaptureSettledTelemetry {
  readonly source: "cockpit" | "voice_control";
  readonly dialect: "openai" | "vllm" | "whisperlivekit" | "deepgram" | null;
  /** Which transcription produced the final text. */
  readonly path: "realtime" | "batch" | "dual_pass" | null;
  /** Why realtime gave way to batch; `stream_ended` is a clean close without a final transcript. */
  readonly fallbackCode:
    | VoiceTranscriptionError["code"]
    | "stream_ended"
    | "defect"
    | "interrupted"
    | "stalled"
    | null;
  readonly cleanupOutcome:
    | "cleaned"
    | "unchanged"
    | "empty"
    | "skipped"
    | "timeout"
    | "failed"
    | null;
  readonly outcome: "completed" | "cancelled" | "error" | "interrupted";
  readonly firstPartialMs: number | null;
  readonly stopToFinalMs: number | null;
  /** Feeds only the batch timer; the settled log omits it. */
  readonly batchMs: number | null;
  readonly audioMs: number | null;
  readonly finalChars: number | null;
  readonly cleanupMs: number | null;
}

const recordDuration = (metric: Metric.Metric<Duration.Duration, unknown>, ms: number | null) =>
  ms === null ? Effect.void : Metric.update(metric, Duration.millis(ms));

export const recordVoiceCaptureSettled = Effect.fn("VoiceObservability.recordCaptureSettled")(
  function* (input: VoiceCaptureSettledTelemetry) {
    const { source, dialect, path, fallbackCode, cleanupOutcome, outcome } = input;
    yield* increment(voiceSessionsTotal, {
      source,
      dialect: dialect ?? "none",
      path: path ?? "none",
      outcome,
    });
    if (fallbackCode !== null) {
      yield* increment(voiceRealtimeFallbacksTotal, { reason: fallbackCode });
    }
    if (cleanupOutcome !== null) yield* increment(voiceCleanupTotal, { outcome: cleanupOutcome });
    yield* recordDuration(voiceFirstPartialDuration, input.firstPartialMs);
    yield* recordDuration(voiceStopToFinalDuration, input.stopToFinalMs);
    yield* recordDuration(voiceBatchDuration, input.batchMs);
    yield* recordDuration(voiceCleanupDuration, input.cleanupMs);
    // Pick each field, so an excess property on the input can never reach the log.
    yield* Effect.logInfo("voice.capture.settled", {
      source,
      dialect,
      path,
      fallbackCode,
      cleanupOutcome,
      outcome,
      firstPartialMs: input.firstPartialMs,
      stopToFinalMs: input.stopToFinalMs,
      audioMs: input.audioMs,
      finalChars: input.finalChars,
      cleanupMs: input.cleanupMs,
    });
  },
);

// Built from a string so the pattern holds no literal control character.
const ANSI_CSI = new RegExp("\\u001b\\[[0-?]*[ -/]*[@-~]", "gu");

/** One printable line holding the newest `maxBytes` of process output, where the error usually is. */
export function sanitizeStderrSnippet(raw: string, maxBytes = 256): string {
  const printable = raw
    .replace(ANSI_CSI, "")
    .replace(/[\s\u0085]+/gu, " ")
    // Format characters include every bidi control, zero-width character, and BOM.
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .trim();
  return truncateUtf8Tail(printable, maxBytes, "").trim();
}

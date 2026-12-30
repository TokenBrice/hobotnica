import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import {
  metricAttributes,
  voiceBatchDuration,
  voiceCleanupDuration,
  voiceCleanupTotal,
  voiceFirstPartialDuration,
  voiceRealtimeFallbacksTotal,
  voiceSessionsTotal,
  voiceStopToFinalDuration,
} from "../observability/Metrics.ts";
import {
  recordVoiceCaptureSettled,
  sanitizeStderrSnippet,
  type VoiceCaptureSettledTelemetry,
} from "./voiceObservability.ts";

const batchFallback: VoiceCaptureSettledTelemetry = {
  source: "cockpit",
  dialect: "vllm",
  path: "batch",
  fallbackCode: "timeout",
  cleanupOutcome: "cleaned",
  outcome: "completed",
  firstPartialMs: 120,
  stopToFinalMs: 900,
  batchMs: 700,
  audioMs: 4000,
  finalChars: 42,
  cleanupMs: 350,
};
const cancelled: VoiceCaptureSettledTelemetry = {
  source: "voice_control",
  dialect: null,
  path: null,
  fallbackCode: null,
  cleanupOutcome: null,
  outcome: "cancelled",
  firstPartialMs: null,
  stopToFinalMs: null,
  batchMs: null,
  audioMs: null,
  finalChars: null,
  cleanupMs: null,
};

const settle = Effect.fnUntraced(function* (input: VoiceCaptureSettledTelemetry) {
  const logs: unknown[] = [];
  const logger = Logger.make(({ message, logLevel }) => {
    logs.push([logLevel, message]);
  });
  yield* recordVoiceCaptureSettled(input).pipe(
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  );
  return logs;
});
const withRegistry = Effect.provideService(Metric.MetricRegistry);

describe("recordVoiceCaptureSettled", () => {
  it.effect("updates every voice metric for a batch fallback with cleanup", () =>
    Effect.gen(function* () {
      yield* settle(batchFallback);
      const count = (counter: Metric.Counter<number>, attributes: Record<string, string>) =>
        Metric.value(Metric.withAttributes(counter, metricAttributes(attributes))).pipe(
          Effect.map((state) => state.count),
        );
      expect(
        yield* count(voiceSessionsTotal, {
          source: "cockpit",
          dialect: "vllm",
          path: "batch",
          outcome: "completed",
        }),
      ).toBe(1);
      expect(yield* count(voiceRealtimeFallbacksTotal, { reason: "timeout" })).toBe(1);
      expect(yield* count(voiceCleanupTotal, { outcome: "cleaned" })).toBe(1);
      for (const [timer, sum] of [
        [voiceFirstPartialDuration, 120],
        [voiceStopToFinalDuration, 900],
        [voiceBatchDuration, 700],
        [voiceCleanupDuration, 350],
      ] as const) {
        expect(yield* Metric.value(timer)).toMatchObject({ count: 1, sum });
      }
    }).pipe(withRegistry(new Map())),
  );

  it.effect("counts only the session when nothing was transcribed", () =>
    Effect.gen(function* () {
      yield* settle(cancelled);
      const snapshots = yield* Metric.snapshot;
      expect(snapshots.map(({ id, attributes }) => ({ id, attributes }))).toEqual([
        {
          id: "hobotnica_voice_sessions_total",
          attributes: {
            source: "voice_control",
            dialect: "none",
            path: "none",
            outcome: "cancelled",
          },
        },
      ]);
    }).pipe(withRegistry(new Map())),
  );

  it.effect("logs one line that drops any field outside the allowlist", () =>
    Effect.gen(function* () {
      const leaky = { ...batchFallback, text: "private words", prompt: "private prompt" };
      const { batchMs: _, ...logged } = batchFallback;
      expect(yield* settle(leaky)).toEqual([["Info", ["voice.capture.settled", logged]]]);
    }).pipe(withRegistry(new Map())),
  );
});

describe("sanitizeStderrSnippet", () => {
  it("strips ANSI, control, bidi, and zero-width characters onto one line", () => {
    expect(
      sanitizeStderrSnippet(
        "\u001b[1;31merror:\u001b[0m\r\n\tno\u0000 \u202Etar\u2066get\u200B\u0007\n",
      ),
    ).toBe("error: no target");
    expect(sanitizeStderrSnippet("\u001b[0m\n\u200F")).toBe("");
  });

  it("keeps the newest bytes without splitting a character", () => {
    expect(sanitizeStderrSnippet(`old ${"x".repeat(300)}`)).toBe("x".repeat(256));
    const emoji = sanitizeStderrSnippet("🐙".repeat(100), 255);
    expect(emoji).toBe("🐙".repeat(63));
    expect(sanitizeStderrSnippet("abc", 0)).toBe("");
  });
});

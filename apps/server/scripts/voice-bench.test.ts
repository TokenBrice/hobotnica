import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { encodePcm16Wav } from "../src/voice/wav.ts";
import {
  compareBenchmarks,
  computePunctuationMetrics,
  computeTermRecall,
  computeWer,
  extractPcm16Wav,
  pacedPcm,
  validateBaseUrl,
  verifyManifestEntryHash,
} from "./voice-bench.ts";

it.effect("scores word edits as percentages and preserves French accents", () =>
  Effect.sync(() => {
    expect(computeWer("Hello, WORLD!", "hello world")).toBe(0);
    expect(computeWer("one two three four", "one three five")).toBe(50);
    expect(computeWer("one two", "one two three four five")).toBe(150);
    expect(computeWer("L’été à Montréal.", "l'e\u0301te\u0301 À MONTRÉAL")).toBe(0);
    expect(computeWer("Été à Montréal", "ete a Montréal")).toBeCloseTo(200 / 3);
    expect(computeWer("Bonjour", "")).toBe(100);
    expect(computeWer("", "")).toBe(0);
  }),
);

it.effect("penalizes the three bogus breaks in the voice pipeline example", () =>
  Effect.sync(() => {
    const reference =
      "Of the whole voice pipeline the whole voice to text pipeline to to solve any bugs.";
    const actual =
      "Of the whole voice. Pipeline the whole voice to text pipeline. To. To solve any bugs.";
    expect(computeWer(reference, actual)).toBe(0);
    expect(computePunctuationMetrics(reference, actual)).toEqual({
      spuriousPer100Words: 18.75,
      precision: 0.25,
      recall: 1,
      f1: 0.4,
    });
  }),
);

it.effect("aligns sentence breaks across insertions and counts missed boundaries", () =>
  Effect.sync(() => {
    const reference = "Use Node.js. Ça va ?";
    expect(computePunctuationMetrics(reference, "Use new Node.js! Ça va.")).toEqual({
      spuriousPer100Words: 0,
      precision: 1,
      recall: 1,
      f1: 1,
    });
    expect(computePunctuationMetrics(reference, "Use Node.js ça va ?").recall).toBe(0.5);
    expect(computePunctuationMetrics("no breaks", "no breaks").f1).toBe(1);
  }),
);

it.effect("matches normalized whole technical terms and preserves significant symbols", () =>
  Effect.sync(() => {
    expect(
      computeTermRecall(
        ["C++", "Effect.fn", "GPU", "café noir"],
        "c++, effect.FN, GPUs and cafe\u0301  noir.",
      ),
    ).toBe(0.75);
    expect(computeTermRecall(["C++", "Node.js"], "C and NodeXjs")).toBe(0);
    expect(computeTermRecall([], "none")).toBeNull();
  }),
);

function report(en = [10, 20, 30], fr = 10, peakVramMiB: number | null = 8192) {
  const clips = en.map((wer, i) => ({
    id: String(i),
    lang: "en" as const,
    fingerprint: String(i),
    wer,
    spuriousPer100Words: 1,
  }));
  return {
    peakVramMiB,
    modes: [
      {
        mode: "stream" as const,
        stopToFinalP95Ms: 200,
        errorCount: 0,
        fallbackCount: 0,
        clips: [
          ...clips,
          { id: "fr", lang: "fr" as const, fingerprint: "fr", wer: fr, spuriousPer100Words: 1 },
        ],
      },
    ],
  };
}

it.effect("pairs by clip ID across order changes and resamples EN deltas deterministically", () =>
  Effect.sync(() => {
    const baseline = report();
    const candidate = report([8, 16, 24], 12);
    candidate.modes[0]!.clips.reverse();
    const result = compareBenchmarks(baseline, candidate);
    expect(result).toEqual(compareBenchmarks(baseline, candidate));
    expect(result.pass).toBe(true);
    expect(result.modes[0]).toMatchObject({ enDelta: -4, enCi95: [-6, -2], frDelta: 2 });
    expect(compareBenchmarks(baseline, report([1, 11, 31])).pass).toBe(false);
    expect(compareBenchmarks(baseline, baseline).pass).toBe(false);
    candidate.modes[0]!.clips[0]!.fingerprint = "different audio";
    expect(() => compareBenchmarks(baseline, candidate)).toThrow("Unpaired");
  }),
);

it.effect(
  "blocks regressions in FR, GPU usage, punctuation, latency or completeness independently",
  () =>
    Effect.sync(() => {
      const baseline = report();
      const better = [5, 15, 25];
      expect(compareBenchmarks(baseline, report(better, 12.01)).pass).toBe(false);
      expect(compareBenchmarks(baseline, report(better, 10, 8193)).pass).toBe(false);
      expect(compareBenchmarks(baseline, report(better, 10, null)).pass).toBe(false);
      expect(compareBenchmarks(baseline, report(better), { maxVramMiB: 4096 }).pass).toBe(false);
      const candidate = report(better);
      const mode = candidate.modes[0]!;
      mode.stopToFinalP95Ms++;
      expect(compareBenchmarks(baseline, candidate).pass).toBe(false);
      mode.stopToFinalP95Ms--;
      mode.clips[0]!.spuriousPer100Words++;
      expect(compareBenchmarks(baseline, candidate).pass).toBe(false);
      mode.clips[0]!.spuriousPer100Words--;
      mode.fallbackCount++;
      expect(compareBenchmarks(baseline, candidate).pass).toBe(false);
      mode.fallbackCount--;
      expect(compareBenchmarks(baseline, candidate, { minEnClips: 5 }).pass).toBe(false);
      const twoModeBaseline = {
        ...baseline,
        modes: [...baseline.modes, { ...baseline.modes[0]!, mode: "batch" as const }],
      };
      expect(() => compareBenchmarks(twoModeBaseline, candidate)).toThrow("Unpaired");
    }),
);

it.effect("never permits live Hobotnica and requires opt-in for the live STT port", () =>
  Effect.sync(() => {
    expect(validateBaseUrl("http://127.0.0.1:18000/")).toBe("http://127.0.0.1:18000");
    expect(() => validateBaseUrl("http://localhost:3873")).toThrow();
    expect(() => validateBaseUrl("https://[::1]:03873/path", true)).toThrow();
    expect(() => validateBaseUrl("http://localhost:08000")).toThrow();
    expect(validateBaseUrl("http://localhost:8000", true)).toBe("http://localhost:8000");
    expect(() => validateBaseUrl("http://192.0.2.1:18000", true)).toThrow();
    expect(() => validateBaseUrl("http://127.0.0.1@localhost:18000")).toThrow();
  }),
);

it.effect("verifies a known SHA-256 and detects a single changed byte", () =>
  Effect.sync(() => {
    const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(verifyManifestEntryHash(Buffer.from("abc"), hash.toUpperCase())).toBe(true);
    expect(verifyManifestEntryHash(Buffer.from("abd"), hash)).toBe(false);
  }),
);

it.effect("skips padded RIFF metadata, rejects truncated audio, stereo and non-PCM16", () =>
  Effect.sync(() => {
    const pcm = Buffer.from([1, 2, 3, 4]);
    const wav = Buffer.from(encodePcm16Wav(pcm));
    const metadata = Buffer.from("JUNK\x03\0\0\0abc\0");
    const extended = Buffer.concat([wav.subarray(0, 36), metadata, wav.subarray(36)]);
    extended.writeUInt32LE(extended.length - 8, 4);
    expect(extractPcm16Wav(extended)).toEqual(pcm);
    expect(() => extractPcm16Wav(extended.subarray(0, -1))).toThrow();
    expect(() => extractPcm16Wav(encodePcm16Wav(pcm, 44100))).toThrow();
    expect(() => extractPcm16Wav(encodePcm16Wav(pcm, 16000, 2))).toThrow();
    wav.writeUInt16LE(3, 20);
    expect(() => extractPcm16Wav(wav)).toThrow();
    extended.writeUInt32LE(42, 48);
    expect(() => extractPcm16Wav(extended)).toThrow();
  }),
);

it.effect("paces 100 ms PCM frames and the final short frame at audio deadlines", () =>
  Effect.gen(function* () {
    const deadlines: number[] = [];
    const stream = pacedPcm(new Uint8Array(7200), (ms) => deadlines.push(ms));
    const fiber = yield* Stream.runCollect(stream).pipe(Effect.forkChild);
    yield* TestClock.adjust(225);
    const chunks = yield* Fiber.join(fiber);
    expect(chunks.map((chunk) => chunk.length)).toEqual([3200, 3200, 800]);
    expect(deadlines).toEqual([100, 200, 225]);
  }),
);

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { computePcm16Levels, encodePcm16Wav } from "./wav.ts";

it.effect("writes PCM16 RIFF sizes and alignment without a trailing partial stereo frame", () =>
  Effect.sync(() => {
    const wav = encodePcm16Wav(Uint8Array.of(1, 2, 3, 4, 5, 6, 7), 48000, 2);
    expect(wav).toEqual(
      Uint8Array.of(
        82,
        73,
        70,
        70,
        40,
        0,
        0,
        0,
        87,
        65,
        86,
        69,
        102,
        109,
        116,
        32,
        16,
        0,
        0,
        0,
        1,
        0,
        2,
        0,
        128,
        187,
        0,
        0,
        0,
        238,
        2,
        0,
        4,
        0,
        16,
        0,
        100,
        97,
        116,
        97,
        4,
        0,
        0,
        0,
        1,
        2,
        3,
        4,
      ),
    );
  }),
);

it.effect("normalizes signed little-endian samples in a subarray", () =>
  Effect.sync(() => {
    expect(computePcm16Levels(new Uint8Array())).toEqual({ rms: 0, peak: 0 });
    expect(computePcm16Levels(Uint8Array.of(1, 0, 128, 0, 64, 1).subarray(1))).toEqual({
      peak: 1,
      rms: Math.sqrt(0.625),
    });
  }),
);

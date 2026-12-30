import { VOICE_PCM_CHANNELS, VOICE_PCM_SAMPLE_RATE } from "@hobotnica/contracts";

export function encodePcm16Wav(
  pcmBytes: Uint8Array,
  sampleRate = VOICE_PCM_SAMPLE_RATE,
  channels = VOICE_PCM_CHANNELS,
): Uint8Array {
  const frameBytes = Math.max(1, channels) * 2;
  const size = pcmBytes.length - (pcmBytes.length % frameBytes);
  const wav = new Uint8Array(44 + size);
  const view = new DataView(wav.buffer);
  const encoder = new TextEncoder();
  wav.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, 36 + size, true);
  wav.set(encoder.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  wav.set(encoder.encode("data"), 36);
  view.setUint32(40, size, true);
  wav.set(pcmBytes.subarray(0, size), 44);
  return wav;
}

export function computePcm16Levels(pcmBytes: Uint8Array): {
  readonly rms: number;
  readonly peak: number;
} {
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.length);
  let sumSq = 0;
  let peak = 0;
  const samples = Math.floor(pcmBytes.length / 2);
  for (let i = 0; i < samples; i++) {
    const value = view.getInt16(2 * i, true) / 32768;
    sumSq += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return { rms: samples === 0 ? 0 : Math.sqrt(sumSq / samples), peak };
}

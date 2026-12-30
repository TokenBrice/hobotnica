// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- The standalone Node CLI samples VRAM and reaps its child outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { isValidLoopbackSttBaseUrl, VOICE_DEFAULT_MODEL } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { applyVoiceDictionary } from "@hobotnica/shared/voiceDictionary";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import { fetch } from "undici";
import * as VoiceTranscription from "../src/voice/VoiceTranscription.ts";

const defaultUrl = "http://127.0.0.1:18000";
const defaultBudget = 8192;
const bytesPerMs = 32;
const chunkBytes = bytesPerMs * 100;

export function validateBaseUrl(value: string, allowPort8000 = false) {
  if (!isValidLoopbackSttBaseUrl(value)) throw new Error("Expected an HTTP(S) loopback STT URL");
  const url = new URL(value);
  if (url.port === "3873" || (url.port === "8000" && !allowPort8000)) {
    throw new Error(`Refusing live port ${url.port}`);
  }
  return url.href.replace(/\/+$/, "");
}

function sha256(bytes: Uint8Array | string) {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export function verifyManifestEntryHash(bytes: Uint8Array, expectedSha256: string) {
  return sha256(bytes) === expectedSha256.toLowerCase();
}

export function extractPcm16Wav(bytes: Uint8Array) {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (
    wav.length < 12 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE" ||
    wav.readUInt32LE(4) + 8 !== wav.length
  ) {
    throw new Error("Invalid RIFF/WAVE header or length");
  }
  let format = false;
  let pcm: Buffer | undefined;
  for (let offset = 12; offset < wav.length;) {
    const start = offset + 8;
    if (start > wav.length) throw new Error("Truncated WAV chunk header");
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    offset = start + size + (size % 2);
    if (offset > wav.length) throw new Error("Truncated WAV chunk");
    if (id === "fmt ") {
      if (
        format ||
        size < 16 ||
        wav.readUInt16LE(start) !== 1 ||
        wav.readUInt16LE(start + 2) !== 1 ||
        wav.readUInt32LE(start + 4) !== 16000 ||
        wav.readUInt32LE(start + 8) !== 32000 ||
        wav.readUInt16LE(start + 12) !== 2 ||
        wav.readUInt16LE(start + 14) !== 16
      ) {
        throw new Error("Expected 16 kHz mono PCM16 WAV");
      }
      format = true;
    } else if (id === "data") {
      if (pcm || !size || size % 2) throw new Error("Invalid WAV data chunk");
      pcm = wav.subarray(start, start + size);
    }
  }
  if (!format || !pcm) throw new Error("Missing WAV format or data chunk");
  return pcm;
}

const Language = Schema.Literals(["en", "fr"]);
const Entry = Schema.Struct({
  id: Schema.NonEmptyString,
  wavPath: Schema.NonEmptyString,
  sha256: Schema.String,
  lang: Language,
  reference: Schema.NonEmptyString,
  terms: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  mic: Schema.optionalKey(Schema.String),
});
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(Entry));

async function loadManifest(path: string) {
  const ids = new Set<string>();
  const clips = [];
  for (const line of (await NodeFSP.readFile(path, "utf8")).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = decodeEntry(line);
    if (ids.has(entry.id)) throw new Error(`Duplicate clip id ${entry.id}`);
    ids.add(entry.id);
    if (!tokenize(entry.reference).length)
      throw new Error(`Missing reference words for ${entry.id}`);
    const wavBytes = await NodeFSP.readFile(
      NodePath.resolve(NodePath.dirname(path), entry.wavPath),
    );
    if (!verifyManifestEntryHash(wavBytes, entry.sha256))
      throw new Error(`SHA-256 mismatch for ${entry.id}`);
    clips.push({ ...entry, wavBytes, pcm: extractPcm16Wav(wavBytes) });
  }
  if (!clips.length) throw new Error("Empty manifest");
  return clips;
}

type Clip = Awaited<ReturnType<typeof loadManifest>>[number];

function normalize(text: string) {
  return text.normalize("NFC").toLowerCase().replaceAll("’", "'");
}

function tokenize(text: string) {
  const words: Array<{ word: string; boundary: boolean }> = [];
  for (const match of normalize(text).matchAll(/[\p{L}\p{N}\p{M}]+|[.!?…]+(?![\p{L}\p{N}])/gu)) {
    const token = match[0];
    if (/^[.!?…]/u.test(token)) {
      const last = words.at(-1);
      if (last) last.boundary = true;
    } else {
      words.push({ word: token, boundary: false });
    }
  }
  return words;
}

// Trace word edits backwards so an insertion doesn't shift every subsequent boundary.
function scoreWords(reference: string, hypothesis: string) {
  const ref = tokenize(reference);
  const hyp = tokenize(hypothesis);
  const width = hyp.length + 1;
  const distances = new Uint32Array((ref.length + 1) * width);
  for (let j = 0; j < width; j++) distances[j] = j;
  for (let i = 1; i <= ref.length; i++) {
    distances[i * width] = i;
    for (let j = 1; j < width; j++) {
      const k = i * width + j;
      distances[k] = Math.min(
        distances[k - 1]! + 1,
        distances[k - width]! + 1,
        distances[k - width - 1]! + Number(ref[i - 1]!.word !== hyp[j - 1]!.word),
      );
    }
  }
  let matches = 0;
  let spurious = 0;
  let i = ref.length;
  let j = hyp.length;
  while (j > 0) {
    const k = i * width + j;
    const actual = hyp[j - 1]!;
    const expected = ref[i - 1];
    const aligned =
      expected &&
      distances[k] === distances[k - width - 1]! + Number(expected.word !== actual.word);
    if (!aligned && i && distances[k] === distances[k - width]! + 1) {
      i--;
      continue;
    }
    if (actual.boundary) {
      if (aligned && expected.boundary) matches++;
      else if (j < hyp.length) spurious++;
    }
    if (aligned) i--;
    j--;
  }
  const predicted = hyp.filter((w) => w.boundary).length;
  const target = ref.filter((w) => w.boundary).length;
  return {
    wer: (100 * distances.at(-1)!) / Math.max(1, ref.length),
    punctuation: {
      spuriousPer100Words: (100 * spurious) / Math.max(1, ref.length),
      precision: predicted ? matches / predicted : Number(!target),
      recall: target ? matches / target : 1,
      f1: predicted + target ? (2 * matches) / (predicted + target) : 1,
    },
  };
}

export function computeWer(reference: string, hypothesis: string) {
  return scoreWords(reference, hypothesis).wer;
}

export function computePunctuationMetrics(reference: string, hypothesis: string) {
  return scoreWords(reference, hypothesis).punctuation;
}

export function computeTermRecall(terms: readonly string[], hypothesis: string) {
  const text = normalize(hypothesis).replace(/\s+/gu, " ");
  const hits = terms.filter((term) => {
    const literal = RegExp.escape(normalize(term).trim().replace(/\s+/gu, " "));
    return (
      literal &&
      new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])${literal}(?![\p{L}\p{M}\p{N}_])`, "u").test(
        text,
      )
    );
  });
  return terms.length ? hits.length / terms.length : null;
}

function mean(values: readonly number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values: number[], p: number) {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;
}

const Mode = Schema.Literals(["stream", "batch"]);
type Mode = typeof Mode.Type;
const Metric = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Benchmark = Schema.Struct({
  peakVramMiB: Schema.NullOr(Metric),
  modes: Schema.Array(
    Schema.Struct({
      mode: Mode,
      errorCount: Metric,
      fallbackCount: Metric,
      stopToFinalP95Ms: Schema.NullOr(Metric),
      clips: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          lang: Language,
          fingerprint: Schema.String,
          wer: Metric,
          spuriousPer100Words: Metric,
        }),
      ),
    }),
  ),
});
type Benchmark = typeof Benchmark.Type;
const decodeBaseline = Schema.decodeUnknownSync(Schema.fromJsonString(Benchmark));

function bootstrap(deltas: number[]) {
  let seed = 0x5070;
  const means = Array.from({ length: 1000 }, () => {
    let sum = 0;
    for (let i = 0; i < deltas.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      sum += deltas[Math.floor((seed / 2 ** 32) * deltas.length)]!;
    }
    return sum / deltas.length;
  });
  return [percentile(means, 0.025)!, percentile(means, 0.975)!] as const;
}

export function compareBenchmarks(
  baseline: Benchmark,
  candidate: Benchmark,
  { maxVramMiB = defaultBudget, minEnClips = 1 } = {},
) {
  const vram = candidate.peakVramMiB !== null && candidate.peakVramMiB <= maxVramMiB;
  if (baseline.modes.length !== candidate.modes.length) {
    throw new Error("Unpaired benchmark modes or clips");
  }
  const modes = candidate.modes.map((result) => {
    const before = baseline.modes.find((m) => m.mode === result.mode);
    if (!before || before.clips.length !== result.clips.length)
      throw new Error("Unpaired benchmark modes or clips");
    const remaining = new Map(before.clips.map((clip) => [clip.id, clip]));
    const en: number[] = [],
      fr: number[] = [],
      periods: number[] = [];
    for (const clip of result.clips) {
      const prior = remaining.get(clip.id);
      if (!prior || prior.lang !== clip.lang || prior.fingerprint !== clip.fingerprint) {
        throw new Error(`Unpaired clip ${clip.id}`);
      }
      remaining.delete(clip.id);
      (clip.lang === "en" ? en : fr).push(clip.wer - prior.wer);
      periods.push(clip.spuriousPer100Words - prior.spuriousPer100Words);
    }
    if (!en.length || !fr.length) throw new Error("Comparison requires paired EN and FR clips");
    const enCi95 = bootstrap(en.sort((a, b) => a - b));
    const frDelta = mean(fr);
    const spuriousDelta = mean(periods);
    const gates = {
      enImprovement: en.length >= minEnClips && enCi95[1] < 0,
      french: frDelta <= 2,
      punctuation: spuriousDelta <= 0,
      latency:
        before.stopToFinalP95Ms !== null &&
        result.stopToFinalP95Ms !== null &&
        result.stopToFinalP95Ms <= before.stopToFinalP95Ms,
      complete:
        !before.errorCount && !result.errorCount && !before.fallbackCount && !result.fallbackCount,
    };
    return {
      mode: result.mode,
      enDelta: mean(en),
      enCi95,
      frDelta,
      spuriousDelta,
      gates,
      pass: Object.values(gates).every(Boolean),
    };
  });
  return { pass: vram && modes.length > 0 && modes.every((m) => m.pass), vram, modes };
}

const decodeMode = Schema.decodeUnknownSync(Mode);
function parseOptions(argv: readonly string[]) {
  const { values } = NodeUtil.parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : [...argv],
    allowNegative: true,
    options: {
      manifest: { type: "string", default: ".hobotnica/voice-bench/manifest.jsonl" },
      "base-url": { type: "string", default: defaultUrl },
      "allow-port-8000": { type: "boolean" },
      model: { type: "string", default: VOICE_DEFAULT_MODEL },
      mode: { type: "string", default: "both" },
      repeats: { type: "string", default: "3" },
      warmup: { type: "boolean", default: true },
      "max-vram-mib": { type: "string", default: String(defaultBudget) },
      spawn: { type: "string" },
      out: { type: "string" },
      compare: { type: "string" },
      prompt: { type: "string" },
    },
  });
  const modes: Mode[] = values.mode === "both" ? ["stream", "batch"] : [decodeMode(values.mode)];
  const repeats = Number(values.repeats);
  const maxVramMiB = Number(values["max-vram-mib"]);
  if (![repeats, maxVramMiB].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Expected positive integer repeats and VRAM limit");
  }
  return {
    baseUrl: validateBaseUrl(values["base-url"], values["allow-port-8000"]),
    model: values.model,
    prompt: values.prompt,
    manifest: values.manifest,
    warmup: values.warmup,
    spawn: values.spawn,
    out: values.out,
    compare: values.compare,
    repeats,
    maxVramMiB,
    modes,
  };
}
type Options = ReturnType<typeof parseOptions>;

const now = Effect.map(Clock.monotonicTimeNanos, (ns) => Number(ns) / 1e6);

export function pacedPcm(pcm: Uint8Array, onChunk: (ms: number, end: number) => void) {
  return Stream.unwrap(
    Effect.map(now, (start) =>
      Stream.unfold(
        0,
        Effect.fnUntraced(function* (offset) {
          if (offset >= pcm.length) return undefined;
          const end = Math.min(offset + chunkBytes, pcm.length);
          const wait = start + end / bytesPerMs - (yield* now);
          if (wait > 0) yield* Effect.sleep(wait);
          onChunk(yield* now, end);
          return [pcm.subarray(offset, end), end] as const;
        }),
      ),
    ),
  );
}

const measure = Effect.fn("VoiceBench.measure")(function* (
  clip: Clip,
  mode: Mode,
  options: Options,
) {
  const service = yield* VoiceTranscription.VoiceTranscription;
  const input = {
    baseUrl: options.baseUrl,
    model: options.model,
    language: clip.lang,
    ...(options.prompt ? { prompt: options.prompt } : {}),
  };
  const durationMs = clip.pcm.length / bytesPerMs;
  const start = yield* now;
  let first: number | undefined;
  let last = start;
  let ttfpMs: number | null = null;
  let final: number | undefined;
  let text = "";
  let fallback: string | null = null;
  let error: string | null = null;
  if (mode === "stream") {
    let sent = 0;
    const pcmChunks = pacedPcm(clip.pcm, (ms, end) => {
      sent = end;
      first ??= ms;
      last = ms;
    });
    const result = yield* service.streamTranscribe({ ...input, pcmChunks }).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          if (event.type === "partial" && event.text.trim() && first !== undefined) {
            ttfpMs ??= (yield* now) - first;
          }
          if (event.type === "final") {
            final = yield* now;
            text = event.text;
          }
        }),
      ),
      Effect.timeout(durationMs + 40_000),
      Effect.result,
    );
    if (result._tag === "Failure") {
      fallback = "code" in result.failure ? result.failure.code : "timeout";
    } else if (!text) fallback = "missing_final";
    else if (sent !== clip.pcm.length) fallback = "early_final";
  }
  if (mode === "batch" || fallback) {
    const result = yield* Effect.result(service.transcribe({ ...input, wavBytes: clip.wavBytes }));
    final = yield* now;
    if (result._tag === "Failure") {
      error = result.failure.code;
      text = "";
    } else text = result.success.text;
  }
  const transcript = applyVoiceDictionary(
    text,
    (clip.terms ?? []).map((term) => ({ term })),
  );
  return {
    transcript,
    error,
    fallback,
    ttfpMs,
    stopToFinalMs: error ? null : final! - last,
    rtf: error ? null : (final! - start) / durationMs,
    termRecall: computeTermRecall(clip.terms ?? [], transcript),
    ...scoreWords(clip.reference, transcript),
  };
});

const languageWer = (
  lang: Clip["lang"],
  entries: readonly { lang: Clip["lang"]; wer: number }[],
) => {
  const values = entries.filter((clip) => clip.lang === lang).map((clip) => clip.wer);
  return values.length ? mean(values) : null;
};

const benchmark = Effect.fn("VoiceBench.run")(function* (clips: Clip[], options: Options) {
  const modes = [];
  for (const mode of options.modes) {
    if (options.warmup) yield* measure(clips[0]!, mode, options);
    const scores = [];
    for (const clip of clips) {
      const runs = [];
      for (let i = 0; i < options.repeats; i++) runs.push(yield* measure(clip, mode, options));
      scores.push({
        id: clip.id,
        lang: clip.lang,
        mic: clip.mic,
        durationMs: clip.pcm.length / bytesPerMs,
        fingerprint: sha256(clip.sha256.toLowerCase() + clip.reference),
        wer: mean(runs.map((run) => run.wer)),
        spuriousPer100Words: mean(runs.map((run) => run.punctuation.spuriousPer100Words)),
        runs,
      });
    }
    const runs = scores.flatMap((clip) => clip.runs);
    const recalls = runs.flatMap((run) => run.termRecall ?? []);
    modes.push({
      mode,
      clips: scores,
      enWer: languageWer("en", scores),
      frWer: languageWer("fr", scores),
      termRecall: recalls.length ? mean(recalls) : null,
      spuriousPer100Words: mean(scores.map((clip) => clip.spuriousPer100Words)),
      boundaryF1: mean(runs.map((run) => run.punctuation.f1)),
      ttfpP95Ms: percentile(
        runs.flatMap((run) => run.ttfpMs ?? []),
        0.95,
      ),
      stopToFinalP95Ms: percentile(
        runs.flatMap((run) => run.stopToFinalMs ?? []),
        0.95,
      ),
      rtfMedian: percentile(
        runs.flatMap((run) => run.rtf ?? []),
        0.5,
      ),
      errorCount: runs.filter((run) => run.error).length,
      fallbackCount: runs.filter((run) => run.fallback).length,
    });
  }
  return modes;
});

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
async function gpuQuery(query: string) {
  const { stdout } = await execFile(
    "/usr/bin/nvidia-smi",
    [query, "--format=csv,noheader,nounits"],
    { timeout: 2000 },
  );
  return stdout.trim().split("\n").filter(Boolean);
}

async function collectProcessTree(rootPid: number): Promise<Set<number>> {
  const tree = new Set<number>([rootPid]);
  try {
    const entries = await NodeFSP.readdir("/proc");
    const childrenByParent = new Map<number, number[]>();
    await Promise.all(
      entries.map(async (name) => {
        if (!/^\d+$/.test(name)) return;
        const pid = Number(name);
        const stat = await NodeFSP.readFile(`/proc/${name}/stat`, "utf8").catch(() => null);
        if (!stat) return;
        const closeParen = stat.lastIndexOf(")");
        if (closeParen === -1) return;
        const fields = stat.slice(closeParen + 2).split(" ");
        const ppid = Number(fields[1]);
        if (!Number.isInteger(ppid)) return;
        const siblings = childrenByParent.get(ppid);
        if (siblings) siblings.push(pid);
        else childrenByParent.set(ppid, [pid]);
      }),
    );
    const queue = [rootPid];
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const childPid of childrenByParent.get(current) ?? []) {
        if (tree.has(childPid)) continue;
        tree.add(childPid);
        queue.push(childPid);
      }
    }
  } catch {
    // Non-Linux or transient /proc read error: fall back to root PID only.
  }
  return tree;
}

function monitorGpu(pid: number) {
  let peakVramMiB: number | null = null;
  let minFreeVramMiB: number | null = null;
  let probeErrors = 0;
  async function sample() {
    try {
      const [tree, apps, devices] = await Promise.all([
        collectProcessTree(pid),
        gpuQuery("--query-compute-apps=pid,used_gpu_memory"),
        gpuQuery("--query-gpu=memory.free"),
      ]);
      const usage = apps
        .map((line) => line.split(",").map(Number))
        .filter(([id]) => id !== undefined && tree.has(id));
      const used = usage.reduce((sum, row) => sum + row[1]!, 0);
      if (usage.length && Number.isFinite(used)) peakVramMiB = Math.max(peakVramMiB ?? 0, used);
      const free = Math.min(...devices.map(Number));
      if (Number.isFinite(free)) minFreeVramMiB = Math.min(minFreeVramMiB ?? Infinity, free);
    } catch {
      probeErrors++;
    }
  }
  let pending: Promise<void> | undefined;
  const tick = () => {
    pending ??= sample().finally(() => {
      pending = undefined;
    });
  };
  tick();
  const timer = NodeTimers.setInterval(tick, 100);
  return async () => {
    NodeTimers.clearInterval(timer);
    await pending;
    await sample();
    return { pid, peakVramMiB, minFreeVramMiB, probeErrors };
  };
}

async function waitReady(baseUrl: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  while (!deadline.aborted) {
    for (const path of ["/health", "/v1/models"]) {
      const response = await fetch(baseUrl + path, {
        redirect: "error",
        signal: AbortSignal.any([deadline, AbortSignal.timeout(2000)]),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
    }
    await NodeTimersPromises.setTimeout(250, undefined, { signal: deadline }).catch(
      () => undefined,
    );
  }
  signal.throwIfAborted();
  throw new Error("Candidate readiness timed out");
}

async function run(options: Options, clips: Clip[]) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Benchmark interrupted"));
  // Preserve shell syntax (e.g. `CUDA_VISIBLE_DEVICES=0 wlk ...`) and monitor/terminate the exact spawned process tree.
  const child = options.spawn
    ? NodeChildProcess.spawn("/bin/sh", ["-c", options.spawn], {
        stdio: ["ignore", 2, 2],
      })
    : undefined;
  child?.on("error", (error) => controller.abort(error));
  child?.once("exit", () => controller.abort(new Error("Candidate exited during benchmark")));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const stop = child?.pid ? monitorGpu(child.pid) : undefined;
  let gpu;
  let modes;
  try {
    try {
      if (child) await waitReady(options.baseUrl, controller.signal);
      const layer = VoiceTranscription.layer.pipe(
        Layer.provide(Layer.merge(Socket.layerWebSocketConstructorGlobal, FetchHttpClient.layer)),
      );
      modes = await Effect.runPromise(benchmark(clips, options).pipe(Effect.provide(layer)), {
        signal: controller.signal,
      });
    } finally {
      gpu = await stop?.();
    }
    controller.signal.throwIfAborted();
    return { modes, peakVramMiB: gpu?.peakVramMiB ?? null, gpu };
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const pids = await collectProcessTree(child.pid);
      const signalTree = (signal: NodeJS.Signals) => {
        for (const targetPid of pids) {
          try {
            process.kill(targetPid, signal);
          } catch {
            // Child already exited.
          }
        }
      };
      signalTree("SIGTERM");
      const timer = NodeTimers.setTimeout(() => signalTree("SIGKILL"), 3000);
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      NodeTimers.clearTimeout(timer);
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function main() {
  const argv = (await Effect.runPromise(HostProcess.Arguments)).slice(2);
  if (argv.includes("--help")) {
    process.stdout
      .write(`bench:voice [--manifest .hobotnica/voice-bench/manifest.jsonl] [--base-url ${defaultUrl}]
  [--model ${VOICE_DEFAULT_MODEL}] [--mode stream|batch|both] [--repeats 3] [--warmup|--no-warmup]
  [--spawn "foreground command"] [--max-vram-mib 8192] [--prompt text]
  [--out report.json] [--compare baseline.json] [--allow-port-8000]
Each JSONL line needs id, wavPath, sha256, lang (en/fr), reference and optionally terms and mic.
Run a single foreground GPU process bound to the base URL for PID measurements.
WAV paths are relative to the manifest. WER is a percentage, recall and F1 are fractions.
Comparison needs EN and FR clips, measured PID VRAM, a strictly negative EN delta 95% CI,
FR delta <= 2 points, no increase in spurious breaks or p95 latency, and no errors or fallbacks.
\n`);
    return;
  }
  const options = parseOptions(argv);
  const baseline = options.compare
    ? decodeBaseline(await NodeFSP.readFile(options.compare, "utf8"))
    : null;
  const clips = await loadManifest(options.manifest);
  const { spawn: command, out, compare: _compare, modes: _modes, ...settings } = options;
  const report = { ...settings, ...(await run(options, clips)) };
  const comparison = baseline
    ? compareBenchmarks(baseline, report, { ...options, minEnClips: 5 })
    : undefined;
  const json = JSON.stringify({ ...report, comparison }, null, 2) + "\n";
  if (out) {
    await NodeFSP.writeFile(out, json, { mode: 0o600 });
    process.stderr.write(`Wrote benchmark to ${out}\n`);
  } else process.stdout.write(json);
  if (comparison)
    process.stderr.write(comparison.pass ? "Comparison passed\n" : "Comparison failed\n");
  if (report.peakVramMiB === null && (command || comparison)) {
    process.stderr.write(
      "VRAM unverified. Use --spawn with a foreground process that owns its GPU allocation.\n",
    );
  }
  if (
    comparison?.pass === false ||
    report.modes.some((mode) => mode.errorCount) ||
    (command && (report.peakVramMiB === null || report.peakVramMiB > options.maxVramMiB))
  )
    process.exitCode = 1;
}

if (import.meta.main) {
  await main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

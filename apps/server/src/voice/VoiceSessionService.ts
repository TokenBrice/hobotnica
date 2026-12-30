import {
  type CockpitUiVoiceStateCommand,
  type DictationControlInput,
  type ThreadId,
  type VoiceSkipCleanupResult,
  isValidLoopbackSttBaseUrl,
  VoiceCaptureError,
  type VoiceCaptureSessionInput,
  type VoiceCaptureSessionEvent,
  type VoiceTestEndpointInput,
  type VoiceTestEndpointResult,
  type VoiceTranscriptionError,
} from "@hobotnica/contracts";
import {
  applyVoiceDictionary,
  buildVoiceSttPrompt,
  mergeVoiceDictionaries,
} from "@hobotnica/shared/voiceDictionary";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { CockpitUiCommandHub } from "../bridge/CockpitUiCommandHub.ts";
import { resolveDraftThread } from "../bridge/draftBridge.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceCapture from "./VoiceCapture.ts";
import {
  recordVoiceCaptureSettled,
  type VoiceCaptureSettledTelemetry,
} from "./voiceObservability.ts";
import * as VoiceTranscription from "./VoiceTranscription.ts";

const CLI_VOICE_OWNER = Symbol("voice-control");
const GENERIC_BRANCH_NAMES = new Set(["main", "master", "head"]);

function buildProjectContextHints(
  project: { readonly title: string; readonly workspaceRoot: string } | undefined,
  branch: string | null | undefined,
): ReadonlyArray<string> {
  const hints: string[] = [];
  if (project?.title.trim()) hints.push(project.title.trim());
  const root = project?.workspaceRoot.replace(/[\\/]+$/u, "") ?? "";
  const repoName = root.split(/[\\/]/u).at(-1)?.trim();
  if (repoName) hints.push(repoName);
  const trimmedBranch = branch?.trim();
  if (trimmedBranch && !GENERIC_BRANCH_NAMES.has(trimmedBranch.toLowerCase())) {
    hints.push(trimmedBranch);
  }
  return hints;
}

// Keep headroom above VoiceTranscription's 12 s post-commit cap for PCM drain; silent stalls still fail at 5 s inside VoiceTranscription.
const REALTIME_FINAL_TIMEOUT = Duration.millis(VoiceTranscription.REALTIME_COMMIT_MAX_MS + 3_000);

type FallbackReason = Exclude<VoiceCaptureSettledTelemetry["fallbackCode"], null>;
type RealtimeFinal =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: FallbackReason };
type CleanupOutcome = Exclude<VoiceCaptureSettledTelemetry["cleanupOutcome"], null>;

/** Timings and outcomes only: never add transcripts, audio, prompts, device names or paths. */
interface CaptureSettlement {
  readonly source: VoiceCaptureSettledTelemetry["source"];
  readonly startedAtMs: number;
  dialect: VoiceCaptureSettledTelemetry["dialect"];
  path: VoiceCaptureSettledTelemetry["path"];
  outcome: VoiceCaptureSettledTelemetry["outcome"];
  firstPartialAtMs: number | null;
  stoppedAtMs: number | null;
  finalAtMs: number | null;
  batchMs: number | null;
  audioMs: number | null;
  finalChars: number | null;
  cleanupMs: number | null;
  fallbackReason: FallbackReason | null;
  cleanupOutcome: CleanupOutcome | null;
}

function realtimeFailureReason(exit: Exit.Exit<unknown, VoiceTranscriptionError>): FallbackReason {
  if (Exit.isSuccess(exit)) return "stream_ended";
  if (Cause.hasDies(exit.cause)) return "defect";
  return Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "interrupted" as const,
    onSome: ({ code }) => code,
  });
}

type ControlResult =
  | {
      readonly ok: true;
      readonly status: "recording" | "stopping" | "cancelled";
      readonly captureId: string | null;
    }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409 | 503; readonly error: string };

export class VoiceSessionService extends Context.Service<
  VoiceSessionService,
  {
    readonly control: (input: DictationControlInput) => Effect.Effect<ControlResult>;
    readonly skipCleanup: (
      ownerConnection: symbol,
      captureId?: string,
    ) => Effect.Effect<VoiceSkipCleanupResult>;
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
  const scope = yield* Effect.scope;
  const projects = yield* ProjectService;
  const projections = yield* ProjectionStoreV2;
  const commands = yield* CockpitUiCommandHub;
  const generation = yield* TextGeneration;
  const pending = yield* Ref.make(
    new Map<string, { owner: symbol; skip: Deferred.Deferred<void> }>(),
  );
  // The WS handlers already require a local owner. Only an explicit ID may cross into a CLI session.
  let remoteId: string | undefined;
  const controlOwner = (owner: symbol, captureId?: string) =>
    captureId !== undefined && captureId === remoteId ? CLI_VOICE_OWNER : owner;
  const skipCleanup = Effect.fn("VoiceSessionService.skipCleanup")(function* (
    owner: symbol,
    captureId?: string,
  ) {
    const entries = yield* Ref.get(pending);
    for (const [id, entry] of entries) {
      if (
        entry.owner === controlOwner(owner, captureId) &&
        (captureId === undefined || id === captureId)
      ) {
        return { skipped: yield* Deferred.succeed(entry.skip, undefined) };
      }
    }
    return { skipped: false };
  });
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
    const changes = yield* settings.subscribeChanges;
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
    const projectShell = input.projectId
      ? yield* projects.getShell(input.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const thread = input.threadId
      ? yield* projections.findThread(input.threadId).pipe(Effect.orElseSucceed(() => null))
      : null;
    const entries = mergeVoiceDictionaries(voice.customWords, projectShell?.voiceDictionary);
    const contextHints = buildProjectContextHints(projectShell, thread?.branch);
    // The draft goes only to the consented cleanup model, never to the speech service.
    const prompt = buildVoiceSttPrompt(entries, undefined, contextHints);
    const language = input.language ?? voice.language;
    const { maxDurationMs } = voice;
    const { captureId, startedAtMs, levels, pcmChunks, result } = yield* capture.startCapture({
      ownerConnection,
      deviceId: input.deviceId === undefined ? voice.deviceId : input.deviceId,
      maxDurationMs,
    });
    const settlement: CaptureSettlement = {
      source: ownerConnection === CLI_VOICE_OWNER ? "voice_control" : "cockpit",
      startedAtMs,
      dialect: null,
      path: null,
      outcome: "interrupted",
      firstPartialAtMs: null,
      stoppedAtMs: null,
      finalAtMs: null,
      batchMs: null,
      audioMs: null,
      finalChars: null,
      cleanupMs: null,
      fallbackReason: null,
      cleanupOutcome: null,
    };
    // Each partial carries the full text so far, so a slow client only needs the latest.
    const partials = yield* Queue.sliding<
      Extract<VoiceCaptureSessionEvent, { type: "partial" }>,
      Cause.Done
    >(1);
    const realtimeFinal = yield* Deferred.make<RealtimeFinal>();
    const realtime = yield* Stream.suspend(() =>
      speech.streamTranscribe({
        ...voice.local,
        language,
        pcmChunks,
        ...(prompt === undefined ? {} : { prompt }),
      }),
    ).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "dialect") {
            settlement.dialect = event.dialect;
            return;
          }
          if (event.type === "final") {
            yield* Deferred.succeed(realtimeFinal, { ok: true, text: event.text });
            return;
          }
          settlement.firstPartialAtMs ??= yield* Clock.currentTimeMillis;
          const text = applyVoiceDictionary(event.text, entries);
          yield* Queue.offer(partials, { type: "partial", captureId, text });
        }),
      ),
      // Defects must settle the result too, or a stopped capture would wait for it.
      Effect.onExit((exit) =>
        Deferred.succeed(realtimeFinal, { ok: false, reason: realtimeFailureReason(exit) }).pipe(
          Effect.andThen(Queue.end(partials)),
        ),
      ),
      Effect.forkScoped,
    );
    const ready = Stream.succeed<VoiceCaptureSessionEvent>({
      type: "ready",
      captureId,
      startedAtMs,
      maxDurationMs,
    });
    const live = Stream.merge(
      levels.pipe(Stream.ensuring(Queue.end(partials))),
      Stream.fromQueue(partials),
    );
    const finish = Stream.unwrap(
      Effect.map(result, (recording) => {
        if (!recording) {
          return Stream.fromEffect(Fiber.interrupt(realtime)).pipe(
            Stream.drain,
            Stream.concat(
              Stream.succeed<VoiceCaptureSessionEvent>({ type: "cancelled", captureId }),
            ),
          );
        }
        const { wavBytes, ...timing } = recording;
        settlement.audioMs = timing.durationMs;
        settlement.stoppedAtMs = startedAtMs + timing.durationMs;
        const transcribing = Stream.succeed<VoiceCaptureSessionEvent>({
          type: "transcribing",
          captureId,
          ...timing,
        });
        const completed = Stream.unwrap(
          Effect.gen(function* () {
            const streamed = yield* Deferred.await(realtimeFinal).pipe(
              Effect.timeoutOrElse({
                duration: REALTIME_FINAL_TIMEOUT,
                orElse: () => Effect.succeed<RealtimeFinal>({ ok: false, reason: "stalled" }),
              }),
            );
            // Release the socket and the speech model before the batch request or cleanup starts.
            yield* Fiber.interrupt(realtime);
            if (!streamed.ok) settlement.fallbackReason = streamed.reason;
            const result = streamed.ok
              ? { text: streamed.text }
              : yield* Effect.gen(function* () {
                  const batchStartedAt = yield* Clock.currentTimeMillis;
                  const batch = yield* speech.transcribe({
                    ...voice.local,
                    wavBytes,
                    language,
                    ...(prompt === undefined ? {} : { prompt }),
                  });
                  settlement.batchMs = Math.max(
                    0,
                    (yield* Clock.currentTimeMillis) - batchStartedAt,
                  );
                  return batch;
                });
            settlement.path = streamed.ok ? "realtime" : "batch";
            settlement.finalAtMs = yield* Clock.currentTimeMillis;
            const rawText = applyVoiceDictionary(result.text, entries);
            const complete = (text: string): VoiceCaptureSessionEvent => {
              settlement.finalChars = text.length;
              return {
                type: "completed",
                captureId,
                text,
                rawText,
                cleaned: text !== rawText,
                ...timing,
              };
            };
            // A user may revoke consent while audio is being transcribed.
            const cleanup = yield* settings.getSettings.pipe(
              Effect.map(({ voice }) => voice.cleanup),
              Effect.orElseSucceed(() => null),
            );
            if (!cleanup?.enabled || !cleanup.consentedAt || !cleanup.modelSelection) {
              return Stream.succeed(complete(rawText));
            }
            const { modelSelection } = cleanup;
            const skip = yield* Deferred.make<void>();
            yield* Effect.acquireRelease(
              Ref.update(pending, (current) =>
                new Map(current).set(captureId, { owner: ownerConnection, skip }),
              ),
              () =>
                Ref.update(pending, (current) => {
                  const next = new Map(current);
                  next.delete(captureId);
                  return next;
                }),
            );
            const keepRaw = (outcome: CleanupOutcome) => ({ text: rawText, outcome });
            const cleanupStartedAt = yield* Clock.currentTimeMillis;
            const cleaned = Effect.gen(function* () {
              if (yield* Deferred.isDone(skip)) return keepRaw("skipped");
              const { text } = yield* generation.cleanTranscript({
                cwd: "",
                transcript: rawText,
                draftContext: input.draftContext,
                language,
                dictionaryTerms: entries.map(({ term }) => term),
                correctionCue: cleanup.correctionCue,
                modelSelection,
                projectId: input.projectId,
              });
              const trimmed = text.trim();
              if (!trimmed) return keepRaw("empty");
              if (trimmed === rawText) return keepRaw("unchanged");
              return { text: trimmed, outcome: "cleaned" as const };
            }).pipe(
              Effect.raceFirst(Deferred.await(skip).pipe(Effect.as(keepRaw("skipped")))),
              Effect.timeoutOrElse({
                duration: "20 seconds",
                orElse: () => Effect.succeed(keepRaw("timeout")),
              }),
              Effect.orElseSucceed(() => keepRaw("failed")),
              Effect.flatMap(({ text, outcome }) =>
                Effect.map(Clock.currentTimeMillis, (now) => {
                  settlement.cleanupOutcome = outcome;
                  settlement.cleanupMs = Math.max(0, now - cleanupStartedAt);
                  return complete(text);
                }),
              ),
            );
            return Stream.concat(
              Stream.succeed<VoiceCaptureSessionEvent>({ type: "cleaning", captureId, rawText }),
              Stream.fromEffect(cleaned),
            );
          }),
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
    const disabled = changes.pipe(
      Stream.filter(({ voice }) => !voice.enabled),
      Stream.runHead,
      Effect.flatMap((change) =>
        Option.isNone(change) ? Effect.never : capture.cancelCapture(ownerConnection, captureId),
      ),
      Effect.andThen(Effect.fail("disabled" as const)),
    );
    return ready.pipe(
      Stream.concat(live),
      Stream.concat(finish),
      Stream.interruptWhen(disabled),
      Stream.catch(() =>
        Stream.succeed<VoiceCaptureSessionEvent>({ type: "cancelled", captureId }),
      ),
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type === "completed" || event.type === "cancelled") {
            settlement.outcome = event.type;
          } else if (event.type === "error") {
            settlement.outcome = "error";
          }
        }),
      ),
      Stream.ensuring(
        Effect.suspend(() =>
          recordVoiceCaptureSettled({
            source: settlement.source,
            dialect: settlement.dialect,
            path: settlement.path,
            fallbackCode: settlement.fallbackReason,
            cleanupOutcome: settlement.cleanupOutcome,
            outcome: settlement.outcome,
            firstPartialMs:
              settlement.firstPartialAtMs === null
                ? null
                : Math.max(0, settlement.firstPartialAtMs - settlement.startedAtMs),
            stopToFinalMs:
              settlement.stoppedAtMs === null || settlement.finalAtMs === null
                ? null
                : Math.max(0, settlement.finalAtMs - settlement.stoppedAtMs),
            batchMs: settlement.batchMs,
            audioMs: settlement.audioMs,
            finalChars: settlement.finalChars,
            cleanupMs: settlement.cleanupMs,
          }),
        ),
      ),
    );
  });
  const captureSession = (owner: symbol, input: VoiceCaptureSessionInput) =>
    Stream.unwrap(start(owner, input));
  const controlLock = yield* Semaphore.make(1);
  let remote: Fiber.Fiber<void> | undefined;
  const control = Effect.fn("VoiceSessionService.control")(function* (
    input: DictationControlInput,
  ): Effect.fn.Return<ControlResult> {
    const thread =
      input.threadId === undefined
        ? undefined
        : yield* resolveDraftThread(projections, input.threadId);
    if (thread && !thread.ok) return thread;
    if (input.action === "cancel") {
      if (remote) yield* Fiber.interrupt(remote);
      return { ok: true, status: "cancelled", captureId: null };
    }
    if (input.action === "stop" || (input.action === "toggle" && remote)) {
      const { stopping } = yield* capture.stopCapture(CLI_VOICE_OWNER);
      return stopping
        ? { ok: true, status: "stopping", captureId: null }
        : { ok: false, status: 409, error: "not_recording" };
    }
    if (remote) return { ok: false, status: 409, error: "busy" };
    const targetThreadId: ThreadId | null = thread?.id ?? null;
    const started = yield* Deferred.make<ControlResult>();
    const state = (
      phase: CockpitUiVoiceStateCommand["phase"],
      captureId: string | null,
      extra: Pick<
        CockpitUiVoiceStateCommand,
        "startedAtMs" | "truncatedByCap" | "partialText" | "errorMessage"
      > = {},
    ) =>
      commands.dispatchVoiceState({
        type: "voiceStateChanged",
        source: "voice_control",
        phase,
        captureId,
        targetThreadId,
        ...extra,
      });
    let preStartFailure: ControlResult | null = null;
    const failed = Effect.fnUntraced(function* (
      captureId: string | null,
      code: string,
      message: string,
    ) {
      yield* state("error", captureId, { errorMessage: message });
      preStartFailure = {
        ok: false,
        status: code === "busy" ? 409 : code === "voice_disabled" ? 403 : 503,
        error: code,
      };
    });
    let startedAtMs: number | undefined;
    const handle = Effect.fnUntraced(function* (event: VoiceCaptureSessionEvent) {
      const { captureId } = event;
      switch (event.type) {
        case "ready":
          remoteId = event.captureId;
          startedAtMs = event.startedAtMs;
          yield* state("recording", captureId, { startedAtMs });
          yield* Deferred.succeed(started, { ok: true, status: "recording", captureId });
          break;
        case "level":
          break;
        case "partial":
          // Preserve startedAtMs so CockpitUiCommandHub coalescing never drops the timer start.
          yield* state("recording", captureId, {
            ...(startedAtMs === undefined ? {} : { startedAtMs }),
            partialText: event.text,
          });
          break;
        case "transcribing":
          yield* state("transcribing", captureId, { truncatedByCap: event.truncatedByCap });
          break;
        case "cleaning":
          yield* state("cleaning", captureId);
          break;
        case "completed": {
          const delivered = yield* commands.dispatchDictation({
            type: "insertDictation",
            source: "voice_control",
            targetThreadId,
            mode: "append",
            text: event.text,
            rawText: event.rawText,
            cleaned: event.cleaned,
            receivedAt: DateTime.formatIso(yield* DateTime.now),
          });
          if (delivered) yield* state("idle", null, { truncatedByCap: event.truncatedByCap });
          else
            yield* state("error", captureId, {
              errorMessage: "Could not deliver dictation to a visible cockpit window.",
            });
          break;
        }
        case "cancelled":
          yield* state("idle", null);
          break;
        case "error":
          yield* failed(captureId, event.code, event.message);
          break;
      }
    });
    remote = yield* captureSession(CLI_VOICE_OWNER, {
      projectId: thread?.projectId ?? null,
      ...(thread ? { threadId: thread.id } : {}),
      ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
    }).pipe(
      Stream.runForEach(handle),
      Effect.catch((error) => failed(null, error.code, error.detail)),
      Effect.onInterrupt(() => state("idle", null)),
      Effect.ensuring(
        Effect.gen(function* () {
          remoteId = undefined;
          remote = undefined;
          const outcome: ControlResult = preStartFailure ?? {
            ok: false,
            status: 503,
            error: "capture_failed",
          };
          yield* Deferred.succeed(started, outcome);
        }),
      ),
      Effect.forkIn(scope),
    );
    return yield* Deferred.await(started);
  }, controlLock.withPermits(1));
  return VoiceSessionService.of({
    control,
    skipCleanup,
    getStatus: capture.getStatus,
    stopCapture: Effect.fn("VoiceSessionService.stopCapture")(function* (owner, captureId) {
      return yield* capture.stopCapture(controlOwner(owner, captureId), captureId);
    }),
    cancelCapture: Effect.fn("VoiceSessionService.cancelCapture")(function* (owner, captureId) {
      if (remote && controlOwner(owner, captureId) === CLI_VOICE_OWNER) {
        // Interrupt the entire pipeline, including transcription or cleanup after the recorder exits.
        yield* Fiber.interrupt(remote);
        return { cancelled: true };
      }
      return yield* capture.cancelCapture(owner, captureId);
    }),
    testEndpoint,
    captureSession,
  });
});

export const layer = Layer.effect(VoiceSessionService, make);

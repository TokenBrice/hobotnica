import {
  type CockpitUiCommand,
  type CockpitUiVoiceStateCommand,
  type DictationControlInput,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings as ContractServerSettings,
  type ThreadId,
  type VoiceSkipCleanupResult,
  isValidLoopbackSttBaseUrl,
  VoiceCaptureError,
  type VoiceCaptureSessionInput,
  type VoiceCaptureSessionEvent,
  type VoiceSettings,
  type VoiceTestEndpointInput,
  type VoiceTestEndpointResult,
  VoiceTranscriptionError,
} from "@hobotnica/contracts";
import {
  applyVoiceDictionary,
  buildVoiceSttPrompt,
  compileVoiceDictionary,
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
import { CockpitUiCommandHub } from "../bridge/CockpitUiCommandHub.ts";
import { resolveDraftThread } from "../bridge/draftBridge.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { truncateUtf8Head } from "../orchestration-v2/storageCaps.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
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
const MAX_FINALIZING_CAPTURES = 2;
const MIC_TEST_MAX_MS = 15_000;
const CLI_LEVEL_INTERVAL_MS = 100;
const TRANSCRIPT_MAX_BYTES = 64 * 1024;
const STT_PROMPT_MAX_CHARS = 320;
const MAX_HINT_CHARS = 48;
const MAX_PROVIDER_HINTS = 32;
const MAX_CLEANUP_CONTEXT_HINTS = 40;
/** Requests never arrive this late, so a larger gap means the system clock moved back. */
const MAX_REORDER_MS = 30_000;
const GENERIC_BRANCH_NAMES = new Set(["main", "master", "head"]);
const GENERIC_PROVIDER_NAMES = new Set(["acp registry", "the agent", "replay", "replay (dev)"]);
const GENERIC_MODEL_TOKENS = new Set([
  "agent",
  "alpha",
  "audio",
  "auto",
  "base",
  "beta",
  "blue",
  "build",
  "chat",
  "code",
  "custom",
  "default",
  "distil",
  "exp",
  "experimental",
  "extra",
  "fast",
  "flash",
  "free",
  "gpt",
  "green",
  "high",
  "instant",
  "instruct",
  "large",
  "latest",
  "legacy",
  "lite",
  "low",
  "max",
  "medium",
  "mini",
  "model",
  "nano",
  "new",
  "old",
  "open",
  "plan",
  "plus",
  "preview",
  "pro",
  "provider",
  "realtime",
  "reasoning",
  "red",
  "small",
  "standard",
  "thinking",
  "tier",
  "tiny",
  "turbo",
  "ultra",
  "vision",
  "xhigh",
]);

/** Whether a request was issued before one that already arrived. */
const isOvertaken = (issuedAtMs: number, laterMs: number) =>
  issuedAtMs < laterMs && laterMs - issuedAtMs <= MAX_REORDER_MS;

function cleanHint(raw: string): string | null {
  const text = raw
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim()
    .normalize("NFC");
  if (!text || text.length > MAX_HINT_CHARS) return null;
  return text;
}

function mergeUniqueHints(
  groups: ReadonlyArray<ReadonlyArray<string>>,
  limit: number,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const raw of group) {
      const hint = cleanHint(raw);
      if (!hint) continue;
      const key = hint.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hint);
      if (merged.length >= limit) return merged;
    }
  }
  return merged;
}

function extractSpokenTokens(source: string): ReadonlyArray<string> {
  const cleaned = cleanHint(source);
  if (!cleaned) return [];
  const allLower = cleaned === cleaned.toLowerCase();
  const tokens: string[] = [];
  for (const part of cleaned.split(/[\s/_,()-]+/u)) {
    const word = /^(\p{L}+)(?:\d+(?:\.\d+)*)?$/u.exec(part)?.[1];
    if (!word) continue;
    const lower = word.toLowerCase();
    if (word.length < 3 || GENERIC_MODEL_TOKENS.has(lower)) continue;
    tokens.push(allLower ? word.slice(0, 1).toUpperCase() + word.slice(1) : word);
  }
  return tokens;
}

function extractSpokenModelHints(
  model: Pick<ServerProviderModel, "slug" | "name" | "shortName">,
): ReadonlyArray<string> {
  const fromLabels = [
    ...(model.shortName ? extractSpokenTokens(model.shortName) : []),
    ...extractSpokenTokens(model.name),
  ];
  return fromLabels.length > 0 ? fromLabels : extractSpokenTokens(model.slug);
}

function buildProviderAndRosterHints(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<
    ContractServerSettings,
    | "teamRosters"
    | "favorites"
    | "providerModelPreferences"
    | "defaultModelSelection"
    | "fallbackModelSelection"
    | "projectSettingsOverrides"
  >,
  project:
    | {
        readonly id: ProjectId;
        readonly workspaceRoot: string;
        readonly defaultModelSelection: ModelSelection | null;
      }
    | undefined,
): ReadonlyArray<string> {
  const projectOverride = project ? settings.projectSettingsOverrides[project.id] : undefined;
  const enabledProviders = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.status !== "disabled" &&
      provider.availability !== "unavailable" &&
      provider.driver !== "replay" &&
      projectOverride?.providerInstances?.[provider.instanceId]?.enabled !== false,
  );
  const providerById = new Map(enabledProviders.map((provider) => [provider.instanceId, provider]));
  const rawModelsFor = (provider: ServerProvider) =>
    (project?.workspaceRoot
      ? provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === project.workspaceRoot)
          ?.models
      : undefined) ?? provider.models;
  const unavailableSubProvidersFor = (provider: ServerProvider) =>
    new Set(
      (provider.subProviders ?? [])
        .filter((sub) => Boolean(sub.unavailableReason))
        .map((sub) => sub.name),
    );
  const modelsFor = (provider: ServerProvider) => {
    const unavailable = unavailableSubProvidersFor(provider);
    return rawModelsFor(provider).filter(
      (model) => !model.subProvider || !unavailable.has(model.subProvider),
    );
  };
  const hiddenFor = (instanceId: ServerProvider["instanceId"]) =>
    new Set(settings.providerModelPreferences?.[instanceId]?.hiddenModels ?? []);

  const providerNames: string[] = [];
  for (const provider of enabledProviders) {
    const label = cleanHint(provider.displayName ?? provider.badgeLabel ?? "");
    if (label && !GENERIC_PROVIDER_NAMES.has(label.toLowerCase())) {
      providerNames.push(label);
    }
  }

  const priorityModels: string[] = [];
  const addSelection = (
    selection:
      | { readonly instanceId: ServerProvider["instanceId"]; readonly model: string }
      | null
      | undefined,
  ) => {
    if (!selection) return;
    const provider = providerById.get(selection.instanceId);
    if (!provider) return;
    const hidden = hiddenFor(provider.instanceId);
    const unavailable = unavailableSubProvidersFor(provider);
    const matched = rawModelsFor(provider).find(
      (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
    );
    if (matched) {
      if (
        hidden.has(matched.slug) ||
        hidden.has(selection.model) ||
        (matched.subProvider && unavailable.has(matched.subProvider))
      ) {
        return;
      }
      priorityModels.push(...extractSpokenModelHints(matched));
      return;
    }
    if (!hidden.has(selection.model)) {
      priorityModels.push(...extractSpokenTokens(selection.model));
    }
  };
  addSelection(projectOverride?.defaultModelSelection ?? project?.defaultModelSelection);
  addSelection(settings.defaultModelSelection);
  addSelection(settings.fallbackModelSelection);
  for (const favorite of settings.favorites ?? []) {
    addSelection({ instanceId: favorite.provider, model: favorite.model });
  }
  for (const provider of enabledProviders) {
    const hidden = hiddenFor(provider.instanceId);
    for (const model of modelsFor(provider)) {
      if (model.isDefault && !hidden.has(model.slug)) {
        priorityModels.push(...extractSpokenModelHints(model));
      }
    }
  }

  const rosterHints: string[] = [];
  for (const roster of settings.teamRosters) {
    rosterHints.push(...roster.keywords, roster.name);
  }

  const perProviderModels = enabledProviders.map((provider) => {
    const prefs = settings.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(prefs?.hiddenModels ?? []);
    const visible = modelsFor(provider).filter(
      (model) => !model.isLegacy && !hidden.has(model.slug),
    );
    const order = prefs?.modelOrder ?? [];
    if (order.length === 0) return visible;
    const rank = new Map(order.map((slug, index) => [slug, index]));
    return visible.toSorted(
      (left, right) =>
        (rank.get(left.slug) ?? order.length) - (rank.get(right.slug) ?? order.length),
    );
  });
  const remainingModels: string[] = [];
  const maxModels = perProviderModels.reduce((max, list) => Math.max(max, list.length), 0);
  // Interleave across providers so one large catalog cannot crowd out another provider's top models.
  for (let index = 0; index < maxModels; index++) {
    for (const models of perProviderModels) {
      const model = models[index];
      if (model) remainingModels.push(...extractSpokenModelHints(model));
    }
  }

  return mergeUniqueHints(
    [providerNames, priorityModels, rosterHints, remainingModels],
    MAX_PROVIDER_HINTS,
  );
}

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

/** Removes what could disguise or corrupt inserted text. Joiners such as ZWJ stay, as scripts need them. */
function sanitizeTranscript(text: string): string {
  const visible = text
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, (char) =>
      char === "\n" || char === "\t" ? char : "",
    )
    .toWellFormed();
  return truncateUtf8Head(visible, TRANSCRIPT_MAX_BYTES, "");
}

// Keep headroom above VoiceTranscription's 12 s post-commit cap for PCM drain; silent stalls still fail at 5 s inside VoiceTranscription.
const REALTIME_FINAL_TIMEOUT = Duration.millis(VoiceTranscription.REALTIME_COMMIT_MAX_MS + 3_000);
const FINAL_PASS_TIMEOUT = Duration.seconds(15);

/** Cleanup may send text to a remote model, so every gate must be open. */
function permittedCleanup({ cleanup }: VoiceSettings) {
  const { enabled, consentedAt, modelSelection } = cleanup;
  return enabled && consentedAt && modelSelection ? { ...cleanup, modelSelection } : null;
}

type FallbackReason = Exclude<VoiceCaptureSettledTelemetry["fallbackCode"], null>;
type RealtimeFinal =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: FallbackReason };
type CleanupOutcome = Exclude<VoiceCaptureSettledTelemetry["cleanupOutcome"], null>;
type CleanupResult =
  | { readonly outcome: "cleaned"; readonly text: string }
  | { readonly outcome: Exclude<CleanupOutcome, "cleaned"> };

const CLEANUP_SKIPPED: CleanupResult = { outcome: "skipped" };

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

/** One capture from the request to record until its text is delivered or dropped. */
interface Capture {
  readonly owner: symbol;
  /** When the CLI issued the request, or null if it did not say. */
  readonly issuedAtMs: number | null;
  /** Set once, just before `ready` settles. */
  captureId: string | null;
  transport?: "live" | "batch";
  /** The capture ID once the microphone is live, or null when it never started. */
  readonly ready: Deferred.Deferred<string | null>;
  readonly cancel: Deferred.Deferred<void>;
  /** Decided once and synchronously, so a cancel and an accepted cleanup exclude each other. */
  fate: "open" | "cancelled" | "cleaned";
  /** The microphone is free for the next capture. */
  readonly released: Deferred.Deferred<void>;
  /** The capture has delivered its text or never will. */
  readonly settled: Deferred.Deferred<void>;
  /** Earlier CLI captures whose text must be inserted first. */
  predecessors: ReadonlyArray<Capture>;
}

interface SessionState {
  readonly activeRecording: { readonly capture: Capture; readonly stopping: boolean } | null;
  /** In start order. */
  readonly finalizing: ReadonlyArray<Capture>;
  readonly lastStopOrCancelIssuedAtMs: number | null;
}

type Claim =
  | { readonly type: "claimed"; readonly predecessors: ReadonlyArray<Capture> }
  | { readonly type: "wait"; readonly released: Deferred.Deferred<void> }
  | { readonly type: "busy"; readonly detail: string }
  | { readonly type: "stale" };

type ControlResult =
  | {
      readonly ok: true;
      readonly status: "recording" | "stopping" | "cancelled";
      readonly captureId: string | null;
    }
  | { readonly ok: false; readonly status: 400 | 403 | 404 | 409 | 503; readonly error: string };

const CANCELLED_BEFORE_START = {
  ok: true,
  status: "cancelled",
  captureId: null,
} as const satisfies ControlResult;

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
  const providerRegistry = yield* ProviderRegistry;
  const generation = yield* TextGeneration;
  const pending = yield* Ref.make(
    new Map<string, { owner: symbol; decision: Deferred.Deferred<CleanupResult> }>(),
  );
  const sessions = yield* Ref.make<SessionState>({
    activeRecording: null,
    finalizing: [],
    lastStopOrCancelIssuedAtMs: null,
  });
  // The WS handlers already require a local owner. Only an explicit ID may cross into a CLI session.
  const mayControl = (captureOwner: symbol, owner: symbol, captureId: string | undefined) =>
    captureOwner === owner || (captureOwner === CLI_VOICE_OWNER && captureId !== undefined);
  const matches = (target: Capture, owner: symbol, captureId: string | undefined) =>
    mayControl(target.owner, owner, captureId) &&
    (captureId === undefined || target.captureId === captureId);

  const makeCapture = Effect.fnUntraced(function* (
    owner: symbol,
    issuedAtMs: number | null = null,
  ) {
    const session: Capture = {
      owner,
      issuedAtMs,
      captureId: null,
      ready: yield* Deferred.make<string | null>(),
      cancel: yield* Deferred.make<void>(),
      fate: "open",
      released: yield* Deferred.make<void>(),
      settled: yield* Deferred.make<void>(),
      predecessors: [],
    };
    return session;
  });

  /**
   * Reserves the microphone, first waiting out a recording that is already stopping. Run it
   * uninterruptibly together with whatever guarantees `settle`, or the microphone stays reserved.
   */
  const claim = Effect.fnUntraced(function* (target: Capture, issuedAtMs?: number) {
    while (true) {
      const result = yield* Ref.modify(sessions, (state): readonly [Claim, SessionState] => {
        const { activeRecording, finalizing, lastStopOrCancelIssuedAtMs } = state;
        if (
          issuedAtMs !== undefined &&
          lastStopOrCancelIssuedAtMs !== null &&
          (issuedAtMs === lastStopOrCancelIssuedAtMs ||
            isOvertaken(issuedAtMs, lastStopOrCancelIssuedAtMs))
        ) {
          return [{ type: "stale" }, state];
        }
        if (activeRecording?.stopping) {
          return [{ type: "wait", released: activeRecording.capture.released }, state];
        }
        if (activeRecording) {
          return [{ type: "busy", detail: "Another recording is already active." }, state];
        }
        if (finalizing.length >= MAX_FINALIZING_CAPTURES) {
          return [
            { type: "busy", detail: "Earlier recordings are still being transcribed." },
            state,
          ];
        }
        return [
          {
            type: "claimed",
            predecessors:
              target.owner === CLI_VOICE_OWNER
                ? finalizing.filter(({ owner }) => owner === CLI_VOICE_OWNER)
                : [],
          },
          {
            ...state,
            activeRecording: { capture: target, stopping: false },
            // Only a clock that moved back lets an earlier start through, so forget the old time.
            lastStopOrCancelIssuedAtMs:
              issuedAtMs !== undefined &&
              lastStopOrCancelIssuedAtMs !== null &&
              issuedAtMs < lastStopOrCancelIssuedAtMs
                ? null
                : lastStopOrCancelIssuedAtMs,
          },
        ];
      });
      if (result.type !== "wait") {
        if (result.type === "claimed") target.predecessors = result.predecessors;
        return result;
      }
      yield* Effect.interruptible(Deferred.await(result.released));
    }
  });

  const markReady = (target: Capture, captureId: string) =>
    Effect.suspend(() => {
      target.captureId = captureId;
      return Deferred.succeed(target.ready, captureId);
    });

  const releaseMicrophone = (target: Capture, recorded: boolean) =>
    Ref.update(sessions, (state) =>
      state.activeRecording?.capture === target
        ? {
            ...state,
            activeRecording: null,
            finalizing: recorded ? [...state.finalizing, target] : state.finalizing,
          }
        : state,
    ).pipe(Effect.andThen(Deferred.succeed(target.released, undefined)));

  const settle = (target: Capture) =>
    Ref.update(sessions, (state) => {
      target.predecessors = [];
      return {
        ...state,
        activeRecording: state.activeRecording?.capture === target ? null : state.activeRecording,
        finalizing: state.finalizing.filter((entry) => entry !== target),
      };
    }).pipe(
      Effect.andThen(Deferred.succeed(target.ready, null)),
      Effect.andThen(Deferred.succeed(target.released, undefined)),
      Effect.andThen(Deferred.succeed(target.settled, undefined)),
    );

  const skipCleanup = Effect.fn("VoiceSessionService.skipCleanup")(function* (
    owner: symbol,
    captureId?: string,
  ) {
    const entries = yield* Ref.get(pending);
    for (const [id, entry] of entries) {
      if (
        mayControl(entry.owner, owner, captureId) &&
        (captureId === undefined || id === captureId)
      ) {
        return { skipped: yield* Deferred.succeed(entry.decision, CLEANUP_SKIPPED) };
      }
    }
    return { skipped: false };
  });
  const settings = yield* ServerSettings.ServerSettingsService;
  const capture = yield* VoiceCapture.VoiceCapture;
  const speech = yield* VoiceTranscription.VoiceTranscription;

  // Uninterruptible: once marked as stopping, an abandoned request must still stop the microphone.
  const stopRecording = Effect.fnUntraced(function* (eligible: (target: Capture) => boolean) {
    const target = yield* Ref.modify(sessions, (state) => {
      const { activeRecording } = state;
      if (!activeRecording || activeRecording.stopping || !eligible(activeRecording.capture)) {
        return [null, state] as const;
      }
      return [
        activeRecording.capture,
        { ...state, activeRecording: { ...activeRecording, stopping: true } },
      ] as const;
    });
    if (!target) return null;
    const captureId = yield* Deferred.await(target.ready);
    if (captureId === null) return null;
    const { stopping } = yield* capture.stopCapture(target.owner, captureId);
    return stopping ? captureId : null;
  }, Effect.uninterruptible);

  /** Drops the recording in progress, or else the newest capture that is still being finalized. */
  const cancelNewest = Effect.fnUntraced(function* (eligible: (target: Capture) => boolean) {
    const target = yield* Ref.modify(sessions, (state) => {
      const { activeRecording, finalizing } = state;
      const recording =
        activeRecording && eligible(activeRecording.capture) ? activeRecording : null;
      const chosen =
        recording?.capture ??
        finalizing.findLast((entry) => entry.fate !== "cleaned" && eligible(entry));
      if (!chosen) return [null, state] as const;
      chosen.fate = "cancelled";
      return [
        chosen,
        recording ? { ...state, activeRecording: { ...recording, stopping: true } } : state,
      ] as const;
    });
    // Completing a Deferred resumes its waiters at once, so do it only after the state is stored.
    if (target) yield* Deferred.succeed(target.cancel, undefined);
    return target;
  }, Effect.uninterruptible);

  const testEndpoint = Effect.fn("VoiceSessionService.testEndpoint")(function* (
    input: VoiceTestEndpointInput,
  ) {
    const current = yield* Effect.result(settings.getSettings);
    if (current._tag === "Failure")
      return { ok: false, latencyMs: 0, detail: "Could not load voice settings." };
    return yield* speech.testEndpoint({ ...current.success.voice.local, ...input });
  });
  const claimForStream = Effect.fnUntraced(function* (owner: symbol) {
    const target = yield* makeCapture(owner);
    const result = yield* Effect.acquireRelease(claim(target), () => settle(target));
    if (result.type === "busy") {
      return yield* new VoiceCaptureError({ code: "busy", detail: result.detail });
    }
    return target;
  });
  const start = Effect.fn("VoiceSessionService.captureSession")(function* (
    ownerConnection: symbol,
    input: VoiceCaptureSessionInput,
    claimed?: Capture,
  ) {
    const testMic = input.mode === "test_mic";
    const changes = testMic ? Stream.empty : yield* settings.subscribeChanges;
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new VoiceCaptureError({
            code: "capture_failed",
            detail: "Could not load voice settings.",
            cause,
          }),
      ),
    );
    const { voice } = currentSettings;
    const startRecorder = Effect.gen(function* () {
      const deviceId = input.deviceId === undefined ? voice.deviceId : input.deviceId;
      const maxDurationMs = testMic
        ? Math.min(voice.maxDurationMs, MIC_TEST_MAX_MS)
        : voice.maxDurationMs;
      const session = claimed ?? (yield* claimForStream(ownerConnection));
      const markStopping = Ref.update(sessions, (current) =>
        current.activeRecording?.capture === session
          ? { ...current, activeRecording: { ...current.activeRecording, stopping: true } }
          : current,
      );
      const recorder = yield* capture
        .startCapture({ ownerConnection, deviceId, maxDurationMs })
        .pipe(Effect.onInterrupt(() => markStopping));
      // LIFO scope teardown runs this before VoiceCapture terminates pw-record, so a new capture waits instead of hitting busy.
      yield* Effect.addFinalizer(() => markStopping);
      const { captureId, startedAtMs, result } = recorder;
      yield* markReady(session, captureId);
      // Follows the recorder rather than the events, so a slow client cannot keep the microphone claimed.
      yield* result.pipe(
        Effect.orElseSucceed(() => null),
        Effect.flatMap((recording) => releaseMicrophone(session, !testMic && recording !== null)),
        Effect.forkScoped,
      );
      // A capture cancelled while it was starting must never show as recording.
      const ready = Stream.unwrap(
        Effect.map(Deferred.isDone(session.cancel), (cancelled) =>
          cancelled
            ? Stream.empty
            : Stream.succeed<VoiceCaptureSessionEvent>({
                type: "ready",
                captureId,
                startedAtMs,
                maxDurationMs,
              }),
        ),
      );
      return { ...recorder, session, ready };
    });
    if (testMic) {
      const { session, captureId, ready, levels, result } = yield* startRecorder;
      yield* Deferred.await(session.cancel).pipe(
        Effect.andThen(capture.cancelCapture(ownerConnection, captureId)),
        Effect.forkScoped,
      );
      return ready.pipe(
        Stream.concat(levels),
        Stream.concat(
          Stream.fromEffect(result).pipe(Stream.as({ type: "cancelled" as const, captureId })),
        ),
      );
    }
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
    const dictionary = compileVoiceDictionary(entries);
    const projectContextHints = buildProjectContextHints(projectShell, thread?.branch);
    const providers = yield* providerRegistry.getProviders;
    const providerHints = buildProviderAndRosterHints(providers, currentSettings, projectShell);
    const cleanupContextHints = mergeUniqueHints(
      [projectContextHints, providerHints],
      MAX_CLEANUP_CONTEXT_HINTS,
    );
    // The draft goes only to the consented cleanup model, never to the speech service.
    const prompt = buildVoiceSttPrompt(
      entries,
      STT_PROMPT_MAX_CHARS,
      projectContextHints,
      providerHints,
    );
    const language = input.language ?? voice.language;
    const { finalPass, baseUrl, model } = voice.local;
    const { session, captureId, startedAtMs, levels, pcmChunks, result, ready } =
      yield* startRecorder;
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
    const normalize = (text: string) => sanitizeTranscript(applyVoiceDictionary(text, dictionary));
    const realtimeFinal = yield* Deferred.make<RealtimeFinal>();
    let lastPartialText = "";
    const realtime = yield* Stream.suspend(() =>
      speech.streamTranscribe({
        baseUrl,
        model,
        language,
        pcmChunks,
        ...(prompt === undefined ? {} : { prompt }),
      }),
    ).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          session.transport = "live";
          if (event.type === "dialect") {
            settlement.dialect = event.dialect;
            return;
          }
          if (event.type === "final") {
            yield* Deferred.succeed(realtimeFinal, { ok: true, text: event.text });
            return;
          }
          // Dictionary terms can add length and hidden characters, so sanitize after expanding them.
          const text = normalize(event.text);
          if (!text.trim()) return;
          settlement.firstPartialAtMs ??= yield* Clock.currentTimeMillis;
          lastPartialText = text;
          yield* Queue.offer(partials, { type: "partial", captureId, text });
        }),
      ),
      // Defects must settle the result too, or a stopped capture would wait for it.
      Effect.onExit(
        Effect.fnUntraced(function* (exit) {
          const reason = realtimeFailureReason(exit);
          const failed = yield* Deferred.succeed(realtimeFinal, { ok: false, reason });
          if (failed && reason !== "interrupted") session.transport = "batch";
          yield* Queue.end(partials);
        }),
      ),
      Effect.forkScoped,
    );
    const disabled = yield* Deferred.make<void>();
    let cleanupDecision: Deferred.Deferred<CleanupResult> | undefined;
    /** Whether the transcript has left the server, after which an abort can only stop its cleanup. */
    let delivery: "pending" | "aborted" | "delivered" = "pending";
    // One reader, because the change subscription hands each change out only once.
    yield* changes.pipe(
      Stream.runForEach(({ voice }) => {
        if (!voice.enabled) return Deferred.succeed(disabled, undefined);
        return cleanupDecision && !permittedCleanup(voice)
          ? Deferred.succeed(cleanupDecision, CLEANUP_SKIPPED)
          : Effect.void;
      }),
      Effect.forkScoped,
    );
    const live = Stream.merge(
      levels.pipe(Stream.ensuring(Queue.end(partials))),
      Stream.fromQueue(partials),
    );
    const finalize = Effect.fnUntraced(function* (wavBytes: Uint8Array) {
      const audio = { wavBytes, language, ...(prompt === undefined ? {} : { prompt }) };
      const emptyTranscript = () =>
        new VoiceTranscriptionError({
          code: "empty_transcript",
          detail: "No speech was detected.",
        });
      const finalBaseUrl = finalPass.baseUrl ?? baseUrl;
      let finalError: VoiceTranscriptionError | undefined;
      if (finalPass.enabled) {
        // Start the full recording immediately. Realtime can finish in parallel as a fallback.
        const offline = Effect.gen(function* () {
          if (!isValidLoopbackSttBaseUrl(finalBaseUrl)) {
            return yield* new VoiceTranscriptionError({
              code: "invalid_endpoint",
              detail: "Choose an HTTP or HTTPS loopback URL.",
            });
          }
          const result = yield* speech.transcribe({
            ...audio,
            baseUrl: finalBaseUrl,
            model: finalPass.model ?? model,
            sendPrompt: finalPass.sendPrompt,
          });
          const text = normalize(result.text);
          if (!text.trim()) return yield* emptyTranscript();
          return text;
        });
        const [duration, result] = yield* offline.pipe(
          Effect.timeoutOrElse({
            duration: FINAL_PASS_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new VoiceTranscriptionError({
                  code: "timeout",
                  detail: "The local speech service timed out.",
                }),
              ),
          }),
          Effect.result,
          Effect.timed,
        );
        settlement.batchMs = Duration.toMillis(duration);
        if (result._tag === "Success") {
          yield* Fiber.interrupt(realtime);
          return { text: result.success, path: "dual_pass" as const };
        }
        finalError = result.failure;
        settlement.fallbackReason = finalError.code;
      }

      const streamed = yield* Deferred.await(realtimeFinal).pipe(
        Effect.timeoutOrElse({
          duration: REALTIME_FINAL_TIMEOUT,
          orElse: () => Effect.succeed<RealtimeFinal>({ ok: false, reason: "stalled" }),
        }),
      );
      yield* Fiber.interrupt(realtime);
      if (streamed.ok) {
        const text = normalize(streamed.text);
        if (text.trim()) return { text, path: "realtime" as const };
        if (!finalPass.enabled) return yield* emptyTranscript();
      } else {
        settlement.fallbackReason ??= streamed.reason;
      }

      // Don't re-upload to the exact same failed endpoint and model unless the offline pass only timed out.
      const normalizeUrl = (url: string) => (URL.parse(url)?.href ?? url).replace(/\/+$/, "");
      const sameOfflineTarget =
        normalizeUrl(finalBaseUrl) === normalizeUrl(baseUrl) &&
        (finalPass.model ?? model) === model;
      if (!finalError || !sameOfflineTarget || finalError.code === "timeout") {
        const batchStartedAt = yield* Clock.currentTimeMillis;
        const batch = yield* Effect.result(speech.transcribe({ ...audio, baseUrl, model }));
        if (batch._tag === "Success") {
          settlement.batchMs = Math.max(0, (yield* Clock.currentTimeMillis) - batchStartedAt);
          const text = normalize(batch.success.text);
          if (text.trim()) return { text, path: "batch" as const };
          if (!finalPass.enabled) return yield* emptyTranscript();
          finalError = emptyTranscript();
        } else {
          finalError = batch.failure;
        }
      }
      // The words already shown live are better than losing the dictation.
      if (lastPartialText) return { text: lastPartialText, path: "realtime" as const };
      return yield* finalError;
    });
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
        session.transport ??= "batch";
        const transcribing = Stream.succeed<VoiceCaptureSessionEvent>({
          type: "transcribing",
          captureId,
          transport: finalPass.enabled ? "dual_pass" : session.transport,
          ...timing,
        });
        const completed = Stream.unwrap(
          Effect.gen(function* () {
            const { text: rawText, path } = yield* finalize(wavBytes);
            settlement.path = path;
            const transport = path === "realtime" ? "live" : path;
            if (transport !== "dual_pass") session.transport = transport;
            settlement.finalAtMs = yield* Clock.currentTimeMillis;
            settlement.finalChars = rawText.length;
            const complete = (cleanupPending: boolean): VoiceCaptureSessionEvent => ({
              type: "completed",
              captureId,
              transport,
              text: rawText,
              rawText,
              cleaned: false,
              ...(cleanupPending ? { cleanupPending } : {}),
              ...timing,
            });
            // The first result wins, so an acknowledged skip and an applied cleanup exclude each other.
            const decision = yield* Deferred.make<CleanupResult>();
            // Watch for revocation before reading the settings, so no change falls in between.
            cleanupDecision = decision;
            const cleanup = yield* settings.getSettings.pipe(
              Effect.map(({ voice }) => permittedCleanup(voice)),
              Effect.orElseSucceed(() => null),
            );
            if (!cleanup) return Stream.succeed(complete(false));
            const { modelSelection } = cleanup;
            yield* Effect.acquireRelease(
              Ref.update(pending, (current) =>
                new Map(current).set(captureId, { owner: ownerConnection, decision }),
              ),
              () =>
                Ref.update(pending, (current) => {
                  const next = new Map(current);
                  next.delete(captureId);
                  return next;
                }),
            );
            const keepRaw = (outcome: Exclude<CleanupOutcome, "cleaned">): CleanupResult => ({
              outcome,
            });
            const clean = Effect.gen(function* () {
              if (yield* Deferred.isDone(decision)) return CLEANUP_SKIPPED;
              const result = yield* generation.cleanTranscript({
                cwd: "",
                transcript: rawText,
                draftContext: input.draftContext,
                language,
                dictionaryTerms: entries
                  .filter(({ promptOnly }) => !promptOnly)
                  .map(({ term }) => term),
                contextHints: cleanupContextHints,
                correctionCue: cleanup.correctionCue,
                responseTimeout: "18 seconds",
                modelSelection,
                projectId: input.projectId,
              });
              // The model can undo the spelling corrections it was given, so apply them again.
              const text = normalize(result.text.trim()).trim();
              if (!text) return keepRaw("empty");
              if (text === rawText) return keepRaw("unchanged");
              return { outcome: "cleaned", text } satisfies CleanupResult;
            }).pipe(
              Effect.timeoutOrElse({
                duration: "20 seconds",
                orElse: () => Effect.succeed(keepRaw("timeout")),
              }),
              // The provider's own limit is shorter, and it reports a timeout only in the detail.
              Effect.catch(({ detail }) =>
                Effect.succeed(
                  keepRaw(/\btime(?:d[\s-]?|[\s-]?)out\b/iu.test(detail) ? "timeout" : "failed"),
                ),
              ),
              Effect.flatMap((result) =>
                Effect.sync(() => {
                  if (Deferred.isDoneUnsafe(decision)) return;
                  const aborted =
                    session.fate === "cancelled" ||
                    Deferred.isDoneUnsafe(session.cancel) ||
                    Deferred.isDoneUnsafe(disabled);
                  const settled = aborted ? CLEANUP_SKIPPED : result;
                  if (settled.outcome === "cleaned") session.fate = "cleaned";
                  Deferred.doneUnsafe(decision, Effect.succeed(settled));
                }),
              ),
              Effect.andThen(Deferred.await(decision)),
              Effect.raceFirst(Deferred.await(decision)),
            );
            const cleaned = Effect.gen(function* () {
              const startedAt = yield* Clock.currentTimeMillis;
              const result = yield* clean;
              const { outcome } = result;
              settlement.cleanupOutcome = outcome;
              settlement.cleanupMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
              if (result.outcome === "cleaned") {
                settlement.finalChars = result.text.length;
                return { type: "cleanupApplied", captureId, text: result.text, rawText } as const;
              }
              if (outcome === "failed" || outcome === "timeout") {
                yield* Effect.logWarning("voice.cleanup.failed", { captureId, outcome });
              }
              // Unlike a skip, a cancel must not let a client send the raw text on its own.
              if ((yield* Deferred.isDone(session.cancel)) || (yield* Deferred.isDone(disabled))) {
                return { type: "cancelled", captureId } as const;
              }
              return { type: "cleanupFailed", captureId, reason: result.outcome } as const;
            });
            return Stream.succeed(complete(true)).pipe(
              Stream.concat(
                Stream.succeed<VoiceCaptureSessionEvent>({ type: "cleaning", captureId, rawText }),
              ),
              Stream.concat(Stream.fromEffect(cleaned)),
            );
          }),
        );
        return Stream.concat(transcribing, completed);
      }),
    ).pipe(
      Stream.catch((error) =>
        Stream.fromEffect(Fiber.interrupt(realtime)).pipe(
          Stream.drain,
          Stream.concat(
            Stream.succeed<VoiceCaptureSessionEvent>({
              type: "error",
              captureId,
              code: error.code,
              message: error.detail,
            }),
          ),
        ),
      ),
      // Waiting inside the stream lets a cancel or disabled voice still drop the text.
      Stream.tap((event) =>
        event.type === "completed"
          ? Effect.forEach(session.predecessors, ({ settled }) => Deferred.await(settled), {
              discard: true,
            }).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (delivery === "aborted") return Effect.never;
                  delivery = "delivered";
                  return Effect.void;
                }),
              ),
            )
          : Effect.void,
      ),
    );
    const aborted = Deferred.await(session.cancel).pipe(
      Effect.raceFirst(Deferred.await(disabled)),
      Effect.andThen(
        Effect.suspend(() => {
          if (delivery === "delivered") {
            const skipped = cleanupDecision
              ? Deferred.succeed(cleanupDecision, CLEANUP_SKIPPED)
              : Effect.void;
            return Effect.andThen(skipped, Effect.never);
          }
          delivery = "aborted";
          // Signal realtime first: the recorder closing its audio would otherwise commit it as final.
          return Effect.forkChild(Fiber.interrupt(realtime), { startImmediately: true }).pipe(
            Effect.andThen(capture.cancelCapture(ownerConnection, captureId)),
            Effect.andThen(Effect.fail("aborted" as const)),
          );
        }),
      ),
    );
    return ready.pipe(
      Stream.concat(live),
      Stream.concat(finish),
      Stream.interruptWhen(aborted),
      // The recorder reports the same abort, so its terminal event may already be out.
      Stream.catch(() =>
        settlement.outcome === "interrupted"
          ? Stream.succeed<VoiceCaptureSessionEvent>({ type: "cancelled", captureId })
          : Stream.empty,
      ),
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type === "completed") {
            settlement.outcome = event.type;
          } else if (event.type === "cancelled") {
            // Cancelling the cleanup of delivered text leaves the capture completed.
            if (settlement.outcome !== "completed") settlement.outcome = event.type;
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
          }).pipe(
            Effect.annotateLogs(
              finalPass.enabled && settlement.batchMs !== null
                ? { batchMs: settlement.batchMs }
                : {},
            ),
          ),
        ),
      ),
    );
  });
  const captureSession = (owner: symbol, input: VoiceCaptureSessionInput) =>
    Stream.unwrap(start(owner, input));

  const resolveTarget = Effect.fnUntraced(function* (
    requestedThreadId: string | undefined,
    focused: Effect.Success<typeof commands.getFocusedOwnerTarget>,
  ) {
    if (requestedThreadId !== undefined) {
      const thread = yield* resolveDraftThread(projections, requestedThreadId);
      return thread.ok
        ? ({ ok: true, threadId: thread.id, projectId: thread.projectId } as const)
        : thread;
    }
    const { owner, threadId, projectId } = focused;
    if (!owner) {
      return { ok: false, status: 503, error: "cockpit_unavailable" } as const;
    }
    if (threadId === null || projectId !== null) return { ok: true, threadId, projectId } as const;
    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    return { ok: true, threadId, projectId: thread?.projectId ?? null } as const;
  });

  /** Records, finalizes and delivers one CLI capture, settling `started` once the microphone is live. */
  const runRemote = Effect.fnUntraced(function* (
    session: Capture,
    input: DictationControlInput,
    target: { readonly threadId: ThreadId | null; readonly projectId: ProjectId | null },
    owner: Effect.Success<typeof commands.getFocusedOwnerTarget>["owner"],
    started: Deferred.Deferred<ControlResult>,
  ) {
    const targetThreadId = target.threadId;
    let finished = false;
    let lastLevelAt: number | undefined;
    let reportedTransport: CockpitUiVoiceStateCommand["transport"];
    let partialText: string | undefined;
    const state = (
      phase: CockpitUiVoiceStateCommand["phase"],
      captureId: string | null,
      extra: Pick<
        CockpitUiVoiceStateCommand,
        "startedAtMs" | "truncatedByCap" | "partialText" | "errorMessage"
      > = {},
    ) =>
      Effect.suspend(() => {
        if (phase === "idle" || phase === "error") finished = true;
        reportedTransport = session.transport;
        return commands.dispatchVoiceState(
          {
            type: "voiceStateChanged",
            source: "voice_control",
            phase,
            captureId,
            targetThreadId,
            ...(reportedTransport === undefined ? {} : { transport: reportedTransport }),
            ...extra,
          },
          owner,
        );
      });
    const failed = Effect.fnUntraced(function* (
      captureId: string | null,
      code: string,
      message: string,
    ) {
      yield* state("error", captureId, { errorMessage: message });
      // Free the microphone before answering, so the caller can retry at once.
      yield* settle(session);
      yield* Deferred.succeed(started, {
        ok: false,
        status: code === "busy" ? 409 : code === "voice_disabled" ? 403 : 503,
        error: code,
      });
    });
    let startedAtMs: number | undefined;
    // Preserve the timer and last partial when the hub coalesces a transport change.
    const recording = (captureId: string | null) =>
      state("recording", captureId, {
        ...(startedAtMs === undefined ? {} : { startedAtMs }),
        ...(partialText === undefined ? {} : { partialText }),
      });
    let rawDelivered = false;
    const insert = Effect.fnUntraced(function* (
      captureId: string,
      text: Pick<
        Extract<CockpitUiCommand, { type: "insertDictation" }>,
        "text" | "rawText" | "cleaned" | "cleanupPending" | "cleanupReplacement"
      >,
    ) {
      return yield* commands.dispatchDictation({
        type: "insertDictation",
        source: "voice_control",
        captureId,
        targetThreadId,
        mode: "append",
        ...text,
        receivedAt: DateTime.formatIso(yield* DateTime.now),
      });
    });
    const handle = Effect.fnUntraced(function* (event: VoiceCaptureSessionEvent) {
      // Text that no window could take already ended in an error.
      if (finished) return;
      const { captureId } = event;
      switch (event.type) {
        case "ready":
          startedAtMs = event.startedAtMs;
          yield* recording(captureId);
          yield* Deferred.succeed(started, { ok: true, status: "recording", captureId });
          break;
        case "level": {
          const now = yield* Clock.currentTimeMillis;
          if (
            lastLevelAt !== undefined &&
            now >= lastLevelAt &&
            now - lastLevelAt < CLI_LEVEL_INTERVAL_MS
          )
            break;
          lastLevelAt = now;
          if (reportedTransport !== session.transport) yield* recording(captureId);
          yield* commands.dispatchVoiceLevel({
            type: "voiceLevel",
            source: "voice_control",
            captureId: event.captureId,
            rms: event.rms,
            peak: event.peak,
          });
          break;
        }
        case "partial":
          partialText = event.text;
          yield* recording(captureId);
          break;
        case "transcribing":
          yield* state("transcribing", captureId, { truncatedByCap: event.truncatedByCap });
          break;
        case "cleaning":
          yield* state("cleaning", captureId);
          break;
        case "completed": {
          const { text, rawText, cleaned, cleanupPending, truncatedByCap } = event;
          const delivered = yield* insert(event.captureId, {
            text,
            rawText,
            cleaned,
            ...(cleanupPending ? { cleanupPending } : {}),
          });
          if (!delivered) {
            yield* state("error", captureId, {
              errorMessage: "Could not deliver dictation to a cockpit window.",
            });
            yield* Deferred.succeed(session.cancel, undefined);
          } else if (cleanupPending) {
            rawDelivered = true;
            // The words are in place, so later captures need not wait for the cleanup.
            yield* Deferred.succeed(session.settled, undefined);
          } else {
            yield* state("idle", captureId, { truncatedByCap });
          }
          break;
        }
        case "cleanupApplied":
          yield* insert(event.captureId, {
            text: event.text,
            rawText: event.rawText,
            cleaned: true,
            cleanupReplacement: true,
          });
          yield* state("idle", captureId);
          break;
        case "cleanupFailed":
          yield* state("idle", captureId);
          break;
        case "cancelled":
          // Without a start time no window was told about this capture.
          if (startedAtMs === undefined) yield* Deferred.succeed(started, CANCELLED_BEFORE_START);
          // The message tells the window not to send the raw text it already holds.
          else
            yield* state(
              "idle",
              captureId,
              rawDelivered ? { errorMessage: "Transcript cleanup was cancelled." } : {},
            );
          break;
        case "error":
          yield* failed(captureId, event.code, event.message);
          break;
      }
    });
    yield* Stream.unwrap(
      start(
        CLI_VOICE_OWNER,
        {
          projectId: target.projectId,
          threadId: targetThreadId,
          ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
          ...(input.language === undefined ? {} : { language: input.language }),
        },
        session,
      ).pipe(
        Effect.raceFirst(
          Deferred.await(session.cancel).pipe(
            Effect.andThen(Deferred.succeed(started, CANCELLED_BEFORE_START)),
            Effect.as(Stream.empty),
          ),
        ),
      ),
    ).pipe(
      Stream.runForEach(handle),
      Effect.catch((error) => failed(null, error.code, error.detail)),
      // Every pinned capture needs a terminal state, or its window keeps showing live controls.
      Effect.ensuring(
        Effect.suspend(() =>
          finished || startedAtMs === undefined ? Effect.void : state("idle", session.captureId),
        ),
      ),
    );
  });

  const skipNewestCleanup = Effect.fnUntraced(function* (eligible: (target: Capture) => boolean) {
    const { activeRecording, finalizing } = yield* Ref.get(sessions);
    if (activeRecording) return null;
    const entries = yield* Ref.get(pending);
    for (const target of finalizing.toReversed()) {
      const { captureId } = target;
      if (captureId === null || target.fate !== "open" || !eligible(target)) continue;
      const entry = entries.get(captureId);
      if (entry && (yield* Deferred.succeed(entry.decision, CLEANUP_SKIPPED))) return captureId;
    }
    return null;
  });

  const startRemote = Effect.fnUntraced(function* (input: DictationControlInput) {
    // Read before anything can wait, so the capture belongs to the window focused at the request.
    const requested = yield* commands.getFocusedOwnerTarget;
    const session = yield* makeCapture(CLI_VOICE_OWNER, input.issuedAtMs);
    const started = yield* Deferred.make<ControlResult>();
    const pipeline = Effect.gen(function* () {
      // A window may have connected while this start waited for the microphone.
      const focused = requested.owner ? requested : yield* commands.getFocusedOwnerTarget;
      const target = yield* resolveTarget(input.threadId, focused).pipe(
        Effect.raceFirst(Effect.as(Deferred.await(session.cancel), null)),
      );
      if (!target) {
        yield* Deferred.succeed(started, CANCELLED_BEFORE_START);
        return;
      }
      if (!target.ok) {
        yield* settle(session);
        yield* Deferred.succeed(started, target);
        return;
      }
      yield* runRemote(session, input, target, focused.owner, started);
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          settle(session),
          Deferred.succeed(started, { ok: false, status: 503, error: "capture_failed" }),
        ),
      ),
    );
    // Claim before resolving the thread, so a stop that follows finds this capture and waits for it.
    const claimed = yield* claim(
      session,
      input.action === "start" ? input.issuedAtMs : undefined,
    ).pipe(
      Effect.tap(({ type }) => (type === "claimed" ? Effect.forkIn(pipeline, scope) : Effect.void)),
      Effect.uninterruptible,
    );
    if (claimed.type === "stale") {
      return CANCELLED_BEFORE_START;
    }
    if (claimed.type === "busy") {
      if (input.action === "toggle") {
        const captureId = yield* skipNewestCleanup(() => true);
        if (captureId !== null)
          return { ok: true, status: "stopping", captureId } satisfies ControlResult;
      }
      return { ok: false, status: 409, error: "busy" } satisfies ControlResult;
    }
    return yield* Deferred.await(started);
  });

  const control = Effect.fn("VoiceSessionService.control")(function* (
    input: DictationControlInput,
  ): Effect.fn.Return<ControlResult> {
    const { action, issuedAtMs } = input;
    // The CLI acts for the workstation owner, so it also controls a recording started in Cockpit.
    const endsRecording = yield* Ref.modify(sessions, (state) => {
      const { activeRecording, lastStopOrCancelIssuedAtMs: last } = state;
      const ends =
        action === "stop" ||
        action === "cancel" ||
        (action === "toggle" && activeRecording !== null && !activeRecording.stopping);
      if (!ends || issuedAtMs === undefined) return [ends, state] as const;
      const lastStopOrCancelIssuedAtMs =
        last !== null && isOvertaken(issuedAtMs, last) ? last : issuedAtMs;
      return [ends, { ...state, lastStopOrCancelIssuedAtMs }] as const;
    });
    if (!endsRecording) return yield* startRemote(input);
    // Two swapped toggles still end the recording, so only an explicit stop or cancel can be late.
    const eligible = (target: Capture) =>
      action === "toggle" ||
      issuedAtMs === undefined ||
      target.issuedAtMs === null ||
      !isOvertaken(issuedAtMs, target.issuedAtMs);
    if (action === "cancel") {
      const cancelled = yield* cancelNewest(eligible);
      return { ok: true, status: "cancelled", captureId: cancelled?.captureId ?? null };
    }
    const captureId = (yield* stopRecording(eligible)) ?? (yield* skipNewestCleanup(eligible));
    return captureId === null
      ? { ok: false, status: 409, error: "not_recording" }
      : { ok: true, status: "stopping", captureId };
  });
  return VoiceSessionService.of({
    control,
    skipCleanup,
    getStatus: capture.getStatus,
    stopCapture: Effect.fn("VoiceSessionService.stopCapture")(function* (owner, captureId) {
      const stopped = yield* stopRecording((target) => matches(target, owner, captureId));
      return { stopping: stopped !== null };
    }),
    cancelCapture: Effect.fn("VoiceSessionService.cancelCapture")(function* (owner, captureId) {
      const cancelled = yield* cancelNewest((target) => matches(target, owner, captureId));
      return { cancelled: cancelled !== null };
    }),
    testEndpoint,
    captureSession,
  });
});

export const layer = Layer.effect(VoiceSessionService, make);

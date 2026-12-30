import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ModelSelection } from "./modelSelection.ts";
import {
  IsoDateTime,
  TrimmedString,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const VOICE_DEFAULT_BASE_URL = "http://127.0.0.1:8000";
export const VOICE_DEFAULT_MODEL = "large-v3-turbo";
export const VOICE_DEFAULT_MAX_DURATION_MS = 300_000;
export const VOICE_MIN_DURATION_MS = 5_000;
export const VOICE_MAX_DURATION_MS = 300_000;
export const VOICE_PCM_SAMPLE_RATE = 16_000;
export const VOICE_PCM_CHANNELS = 1;
export const VOICE_PCM_MAX_BYTES = 10 * 1024 * 1024;

export function isValidLoopbackSttBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port === "0" ||
      /[?#\\\p{Cc}]/u.test(value)
    )
      return false;
    // URL normalizes short, octal and integer IPv4 forms. Require the literal host too.
    const host = /^https?:\/\/(\[::1\]|localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.exec(
      value,
    )?.[1];
    return host?.toLowerCase() === url.hostname;
  } catch {
    return false;
  }
}

export const VoiceLocalSttBaseUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter(isValidLoopbackSttBaseUrl),
);
export const VoiceLocalSttModel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u),
);
// pw-record receives this as an argument, so it must never read as an option.
export const VoiceDeviceId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^(?!-)[^\p{Cc}\p{Cf}]+$/u),
);
const DeviceId = Schema.NullOr(VoiceDeviceId);
export const VoiceLanguage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/),
);
const MaxDuration = Schema.Int.check(
  Schema.isBetween({ minimum: VOICE_MIN_DURATION_MS, maximum: VOICE_MAX_DURATION_MS }),
);

export const VoiceFinalPassSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  baseUrl: Schema.NullOr(VoiceLocalSttBaseUrl).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  model: Schema.NullOr(VoiceLocalSttModel).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  sendPrompt: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export const VoiceLocalSttSettings = Schema.Struct({
  baseUrl: VoiceLocalSttBaseUrl.pipe(
    Schema.withDecodingDefault(Effect.succeed(VOICE_DEFAULT_BASE_URL)),
  ),
  model: VoiceLocalSttModel.pipe(Schema.withDecodingDefault(Effect.succeed(VOICE_DEFAULT_MODEL))),
  finalPass: VoiceFinalPassSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
export const VoiceShortcutBinding = Schema.Struct({
  code: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  key: Schema.String.check(Schema.isMaxLength(64)),
  altKey: Schema.Boolean,
  ctrlKey: Schema.Boolean,
  shiftKey: Schema.Boolean,
  metaKey: Schema.Boolean,
});
export const DEFAULT_VOICE_SHORTCUT: VoiceShortcutBinding = {
  code: "KeyV",
  key: "v",
  altKey: true,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
};
export const VoiceShortcutMode = Schema.Literals(["auto", "hold", "toggle"]);
export const VOICE_DICTIONARY_MAX_ENTRIES = 100;
export const VOICE_DICTIONARY_MAX_ALIASES = 8;
export const VOICE_DICTIONARY_MAX_TERM_LENGTH = 128;
const DictionaryTerm = TrimmedNonEmptyString.check(
  Schema.isMaxLength(VOICE_DICTIONARY_MAX_TERM_LENGTH),
);
export const VoiceDictionaryEntry = Schema.Struct({
  term: DictionaryTerm,
  aliases: Schema.optionalKey(
    Schema.Array(DictionaryTerm).check(Schema.isMaxLength(VOICE_DICTIONARY_MAX_ALIASES)),
  ),
  promptOnly: Schema.optionalKey(Schema.Boolean),
});
export const VoiceDictionary = Schema.Array(VoiceDictionaryEntry).check(
  Schema.isMaxLength(VOICE_DICTIONARY_MAX_ENTRIES),
);
const CorrectionCue = TrimmedString.check(Schema.isMaxLength(64));
export const VoiceCleanupSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  consentedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  modelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  correctionCue: CorrectionCue.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export const VoiceSkipCleanupInput = Schema.Struct({
  captureId: Schema.optionalKey(Schema.String),
});
export const VoiceSkipCleanupResult = Schema.Struct({ skipped: Schema.Boolean });
export const DictationControlAction = Schema.Literals(["start", "stop", "toggle", "cancel"]);
export const DictationControlInput = Schema.Struct({
  action: DictationControlAction,
  threadId: Schema.optionalKey(Schema.String),
  deviceId: Schema.optionalKey(DeviceId),
  language: Schema.optionalKey(VoiceLanguage),
  issuedAtMs: Schema.optionalKey(NonNegativeInt),
});
export const VoiceRemoteStatePhase = Schema.Literals([
  "idle",
  "recording",
  "transcribing",
  "cleaning",
  "error",
]);

export const VoiceSettings = Schema.Struct({
  shortcut: Schema.NullOr(VoiceShortcutBinding).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_VOICE_SHORTCUT)),
  ),
  shortcutMode: VoiceShortcutMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  customWords: VoiceDictionary.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  cleanup: VoiceCleanupSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  externalDictationBridgeEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  deviceId: DeviceId.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  maxDurationMs: MaxDuration.pipe(
    Schema.withDecodingDefault(Effect.succeed(VOICE_DEFAULT_MAX_DURATION_MS)),
  ),
  language: VoiceLanguage.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  local: VoiceLocalSttSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
export const VoiceSettingsPatch = Schema.Struct({
  shortcut: Schema.optionalKey(Schema.NullOr(VoiceShortcutBinding)),
  shortcutMode: Schema.optionalKey(VoiceShortcutMode),
  customWords: Schema.optionalKey(VoiceDictionary),
  cleanup: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      consentedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
      modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
      correctionCue: Schema.optionalKey(CorrectionCue),
    }),
  ),
  enabled: Schema.optionalKey(Schema.Boolean),
  externalDictationBridgeEnabled: Schema.optionalKey(Schema.Boolean),
  deviceId: Schema.optionalKey(DeviceId),
  maxDurationMs: Schema.optionalKey(MaxDuration),
  language: Schema.optionalKey(VoiceLanguage),
  local: Schema.optionalKey(
    Schema.Struct({
      baseUrl: Schema.optionalKey(VoiceLocalSttBaseUrl),
      model: Schema.optionalKey(VoiceLocalSttModel),
      finalPass: Schema.optionalKey(
        Schema.Struct({
          enabled: Schema.optionalKey(Schema.Boolean),
          baseUrl: Schema.optionalKey(Schema.NullOr(VoiceLocalSttBaseUrl)),
          model: Schema.optionalKey(Schema.NullOr(VoiceLocalSttModel)),
          sendPrompt: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
});

const InternalCause = Schema.optionalKey(Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.optionalKey(Schema.Unknown),
    SchemaTransformation.transformOptional<unknown, unknown>({
      decode: () => Option.none(),
      encode: () => Option.none(),
    }),
  ),
);
const CaptureCode = Schema.Literals([
  "unsupported_platform",
  "voice_disabled",
  "busy",
  "pw_record_missing",
  "pipewire_unavailable",
  "invalid_device",
  "spawn_failed",
  "capture_failed",
]);
const TranscriptionCode = Schema.Literals([
  "invalid_endpoint",
  "network_error",
  "timeout",
  "http_error",
  "invalid_response",
  "empty_transcript",
]);
export class VoiceCaptureError extends Schema.TaggedError<VoiceCaptureError>()(
  "VoiceCaptureError",
  {
    code: CaptureCode,
    detail: Schema.String,
    cause: InternalCause,
  },
) {
  override get message() {
    return this.detail;
  }
}
export class VoiceTranscriptionError extends Schema.TaggedError<VoiceTranscriptionError>()(
  "VoiceTranscriptionError",
  {
    code: TranscriptionCode,
    detail: Schema.String,
    cause: InternalCause,
  },
) {
  override get message() {
    return this.detail;
  }
}

export const VoiceAudioDevice = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  isDefault: Schema.optionalKey(Schema.Boolean),
});
export const VoiceStatusIssue = Schema.Struct({ code: CaptureCode, message: Schema.String });
export const VoiceStatusResult = Schema.Struct({
  platformSupported: Schema.Boolean,
  pwRecordAvailable: Schema.Boolean,
  pipewireSocketPresent: Schema.Boolean,
  micTestSupported: Schema.optionalKey(Schema.Boolean),
  activeCaptureId: Schema.NullOr(Schema.String),
  devices: Schema.Array(VoiceAudioDevice),
  issues: Schema.Array(VoiceStatusIssue),
});
export const VoiceCaptureSessionMode = Schema.Literals(["dictate", "test_mic"]);
export const VoiceCaptureSessionInput = Schema.Struct({
  mode: Schema.optionalKey(VoiceCaptureSessionMode),
  deviceId: Schema.optionalKey(DeviceId),
  language: Schema.optionalKey(VoiceLanguage),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  draftContext: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});
const captureId = Schema.String;
const timing = { durationMs: NonNegativeInt, truncatedByCap: Schema.Boolean };
const Level = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const VoiceCaptureSessionEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    captureId,
    startedAtMs: NonNegativeInt,
    maxDurationMs: MaxDuration,
  }),
  Schema.Struct({
    type: Schema.Literal("level"),
    captureId,
    rms: Level,
    peak: Level,
    elapsedMs: NonNegativeInt,
  }),
  Schema.Struct({ type: Schema.Literal("partial"), captureId, text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("transcribing"),
    captureId,
    transport: Schema.optionalKey(Schema.Literals(["live", "batch", "dual_pass"])),
    ...timing,
  }),
  Schema.Struct({ type: Schema.Literal("cleaning"), captureId, rawText: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("completed"),
    captureId,
    text: Schema.String,
    rawText: Schema.String,
    cleaned: Schema.Boolean,
    cleanupPending: Schema.optionalKey(Schema.Boolean),
    transport: Schema.optionalKey(Schema.Literals(["live", "batch", "dual_pass"])),
    ...timing,
  }),
  Schema.Struct({
    type: Schema.Literal("cleanupApplied"),
    captureId,
    text: Schema.String,
    rawText: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("cleanupFailed"),
    captureId,
    reason: Schema.Literals(["skipped", "timeout", "failed", "empty", "unchanged"]),
  }),
  Schema.Struct({ type: Schema.Literal("cancelled"), captureId }),
  Schema.Struct({
    type: Schema.Literal("error"),
    captureId: Schema.NullOr(captureId),
    code: Schema.Union([CaptureCode, TranscriptionCode]),
    message: Schema.String,
  }),
]);
export const VoiceStopCaptureInput = Schema.Struct({ captureId: Schema.optionalKey(captureId) });
export const VoiceStopCaptureResult = Schema.Struct({ stopping: Schema.Boolean });
export const VoiceCancelCaptureInput = Schema.Struct({ captureId: Schema.optionalKey(captureId) });
export const VoiceCancelCaptureResult = Schema.Struct({ cancelled: Schema.Boolean });
export const VoiceTestEndpointInput = Schema.Struct({
  baseUrl: Schema.optionalKey(VoiceLocalSttBaseUrl),
  model: Schema.optionalKey(VoiceLocalSttModel),
});
export const VoiceTestEndpointResult = Schema.Struct({
  ok: Schema.Boolean,
  latencyMs: NonNegativeInt,
  detail: Schema.optionalKey(Schema.String),
  loadedModels: Schema.optionalKey(Schema.Array(Schema.String)),
  modelMatched: Schema.optionalKey(Schema.Boolean),
  realtimeReady: Schema.optionalKey(Schema.Boolean),
  realtimeDetail: Schema.optionalKey(Schema.String),
});
export type VoiceFinalPassSettings = typeof VoiceFinalPassSettings.Type;
export type VoiceLocalSttSettings = typeof VoiceLocalSttSettings.Type;
export type VoiceSettings = typeof VoiceSettings.Type;
export type VoiceSettingsPatch = typeof VoiceSettingsPatch.Type;
export type VoiceAudioDevice = typeof VoiceAudioDevice.Type;
export type VoiceStatusIssue = typeof VoiceStatusIssue.Type;
export type VoiceStatusResult = typeof VoiceStatusResult.Type;
export type VoiceCaptureSessionInput = typeof VoiceCaptureSessionInput.Type;
export type VoiceCaptureSessionEvent = typeof VoiceCaptureSessionEvent.Type;
export type VoiceStopCaptureInput = typeof VoiceStopCaptureInput.Type;
export type VoiceStopCaptureResult = typeof VoiceStopCaptureResult.Type;
export type VoiceCancelCaptureInput = typeof VoiceCancelCaptureInput.Type;
export type VoiceCancelCaptureResult = typeof VoiceCancelCaptureResult.Type;
export type VoiceTestEndpointInput = typeof VoiceTestEndpointInput.Type;
export type VoiceTestEndpointResult = typeof VoiceTestEndpointResult.Type;
export type VoiceShortcutBinding = typeof VoiceShortcutBinding.Type;
export type VoiceShortcutMode = typeof VoiceShortcutMode.Type;
export type VoiceDictionaryEntry = typeof VoiceDictionaryEntry.Type;
export type VoiceCleanupSettings = typeof VoiceCleanupSettings.Type;
export type VoiceSkipCleanupInput = typeof VoiceSkipCleanupInput.Type;
export type VoiceSkipCleanupResult = typeof VoiceSkipCleanupResult.Type;
export type VoiceDictionary = typeof VoiceDictionary.Type;
export type DictationControlAction = typeof DictationControlAction.Type;
export type DictationControlInput = typeof DictationControlInput.Type;
export type VoiceRemoteStatePhase = typeof VoiceRemoteStatePhase.Type;

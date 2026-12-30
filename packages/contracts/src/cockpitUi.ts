import * as Schema from "effect/Schema";

import { VoiceRemoteStatePhase } from "./voice.ts";
import {
  NonNegativeInt,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ClaudeVilleFocusInput = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literal("follow")),
  threadId: Schema.optionalKey(ThreadId),
  subagentId: Schema.optionalKey(TrimmedNonEmptyString),
  nativeSessionId: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ClaudeVilleFocusInput = typeof ClaudeVilleFocusInput.Type;

export const ClaudeVilleFocusStatus = Schema.Literals(["focused", "unreachable", "rejected"]);
export type ClaudeVilleFocusStatus = typeof ClaudeVilleFocusStatus.Type;

export const ClaudeVilleFocusResult = Schema.Struct({
  ok: Schema.Boolean,
  status: ClaudeVilleFocusStatus,
  detail: Schema.optionalKey(Schema.String),
});
export type ClaudeVilleFocusResult = typeof ClaudeVilleFocusResult.Type;

export const CockpitFocusRequest = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literal("follow")),
  threadId: ThreadId,
  subagentId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  childThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type CockpitFocusRequest = typeof CockpitFocusRequest.Type;

export const CockpitUiFocusCommand = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literal("follow")),
  type: Schema.Literal("focus"),
  threadId: ThreadId,
  subagentId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  childThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  issuedAtMs: Schema.Finite,
});
export const GitHobotnicaDraftKind = Schema.Literals(["diff_hunk", "commit", "pr_comment"]);

const draftFields = {
  kind: GitHobotnicaDraftKind,
  title: Schema.String,
  content: Schema.String,
  filePath: Schema.optionalKey(Schema.String),
  lineRange: Schema.optionalKey(Schema.String),
  commitSha: Schema.optionalKey(Schema.String),
  prNumber: Schema.optionalKey(PositiveInt),
  author: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
};

export const GitHobotnicaDraftInput = Schema.Struct({
  ...draftFields,
  worktreePath: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  untrustedExternal: Schema.optionalKey(Schema.Boolean),
});

export const CockpitUiInsertDraftCommand = Schema.Struct({
  ...draftFields,
  type: Schema.Literal("insertDraft"),
  source: Schema.Literal("githobotnica"),
  targetThreadId: Schema.NullOr(ThreadId),
  candidateThreadIds: Schema.Array(ThreadId),
  untrustedExternal: Schema.Boolean,
  receivedAt: IsoDateTime,
});

export const DictationDraftMode = Schema.Literals(["append", "replace"]);
export const DictationDraftInput = Schema.Struct({
  text: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(DictationDraftMode),
});

export const CockpitUiInsertDictationCommand = Schema.Struct({
  type: Schema.Literal("insertDictation"),
  source: Schema.Literals(["external_dictation", "voice_control"]),
  captureId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rawText: Schema.optionalKey(Schema.String),
  cleaned: Schema.optionalKey(Schema.Boolean),
  cleanupPending: Schema.optionalKey(Schema.Boolean),
  cleanupReplacement: Schema.optionalKey(Schema.Boolean),
  targetThreadId: Schema.NullOr(ThreadId),
  text: Schema.String,
  mode: DictationDraftMode,
  receivedAt: IsoDateTime,
});

const VoiceLevelValue = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const CockpitUiVoiceLevelCommand = Schema.Struct({
  type: Schema.Literal("voiceLevel"),
  source: Schema.Literal("voice_control"),
  captureId: Schema.String,
  rms: VoiceLevelValue,
  peak: VoiceLevelValue,
});
export type CockpitUiVoiceLevelCommand = typeof CockpitUiVoiceLevelCommand.Type;

export const CockpitUiVoiceStateCommand = Schema.Struct({
  type: Schema.Literal("voiceStateChanged"),
  source: Schema.Literal("voice_control"),
  captureId: Schema.NullOr(Schema.String),
  phase: VoiceRemoteStatePhase,
  targetThreadId: Schema.NullOr(ThreadId),
  startedAtMs: Schema.optionalKey(NonNegativeInt),
  truncatedByCap: Schema.optionalKey(Schema.Boolean),
  partialText: Schema.optionalKey(Schema.String),
  errorMessage: Schema.optionalKey(Schema.String),
  transport: Schema.optionalKey(Schema.Literals(["live", "batch"])),
});
export type CockpitUiVoiceStateCommand = typeof CockpitUiVoiceStateCommand.Type;
export const CockpitUiCommand = Schema.Union([
  CockpitUiVoiceLevelCommand,
  CockpitUiVoiceStateCommand,
  CockpitUiFocusCommand,
  CockpitUiInsertDraftCommand,
  CockpitUiInsertDictationCommand,
]);
export type CockpitUiCommand = typeof CockpitUiCommand.Type;

export const CockpitSubscribeUiCommandsInput = Schema.Struct({
  windowId: Schema.optionalKey(TrimmedNonEmptyString),
  visible: Schema.optionalKey(Schema.Boolean),
  focused: Schema.optionalKey(Schema.Boolean),
  activeThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  activeProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
});
export type CockpitSubscribeUiCommandsInput = typeof CockpitSubscribeUiCommandsInput.Type;

export const CockpitMarkWindowPresenceInput = Schema.Struct({
  windowId: TrimmedNonEmptyString,
  visible: Schema.Boolean,
  focused: Schema.Boolean,
  activeThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  activeProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
});

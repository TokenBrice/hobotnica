import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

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
  source: Schema.Literal("external_dictation"),
  targetThreadId: Schema.NullOr(ThreadId),
  text: Schema.String,
  mode: DictationDraftMode,
  receivedAt: IsoDateTime,
});

export const CockpitUiCommand = Schema.Union([
  CockpitUiFocusCommand,
  CockpitUiInsertDraftCommand,
  CockpitUiInsertDictationCommand,
]);
export type CockpitUiCommand = typeof CockpitUiCommand.Type;

export const CockpitSubscribeUiCommandsInput = Schema.Struct({
  windowId: Schema.optionalKey(TrimmedNonEmptyString),
  visible: Schema.optionalKey(Schema.Boolean),
  focused: Schema.optionalKey(Schema.Boolean),
});
export type CockpitSubscribeUiCommandsInput = typeof CockpitSubscribeUiCommandsInput.Type;

export const CockpitMarkWindowPresenceInput = Schema.Struct({
  windowId: TrimmedNonEmptyString,
  visible: Schema.Boolean,
  focused: Schema.Boolean,
});

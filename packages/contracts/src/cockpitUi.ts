import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ClaudeVilleFocusInput = Schema.Struct({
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
  threadId: ThreadId,
  subagentId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  childThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type CockpitFocusRequest = typeof CockpitFocusRequest.Type;

export const CockpitUiCommand = Schema.Struct({
  type: Schema.Literal("focus"),
  threadId: ThreadId,
  subagentId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  childThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  issuedAtMs: Schema.Finite,
});
export type CockpitUiCommand = typeof CockpitUiCommand.Type;

export const CockpitSubscribeUiCommandsInput = Schema.Struct({
  windowId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CockpitSubscribeUiCommandsInput = typeof CockpitSubscribeUiCommandsInput.Type;

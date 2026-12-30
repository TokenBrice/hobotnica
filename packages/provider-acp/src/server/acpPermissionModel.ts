import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  extractToolCallCommand,
  makeToolCallState,
  normalizeToolKind,
  type AcpToolCallState,
} from "./acpToolCallModel.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AcpPermissionRequest {
  readonly kind: string | "unknown";
  readonly detail?: string;
  readonly toolCall?: AcpToolCallState;
}

const isToolCallMeta = Schema.is(Schema.Record(Schema.String, Schema.Json));

/** ACP lets a permission request name its tool call by ID only; omitted (not null) fields come from the tracked call. */
export function withTrackedPermissionToolCall(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  if (tracked === undefined) return params;
  const { title, kind, rawInput, name, _meta } = params.toolCall;
  return {
    ...params,
    toolCall: {
      ...params.toolCall,
      ...(name === undefined && typeof tracked.data.name === "string"
        ? { name: tracked.data.name }
        : {}),
      ...(_meta === undefined && isToolCallMeta(tracked.data.meta)
        ? { _meta: tracked.data.meta }
        : {}),
      ...(title === undefined && typeof tracked.data.title === "string"
        ? { title: tracked.data.title }
        : {}),
      // Unrecognised kinds map to command approvals, so only a tracked execute kind may grant execution.
      ...(kind === undefined && tracked.kind === "execute" ? { kind: "execute" as const } : {}),
      ...(rawInput === undefined && tracked.data.rawInput !== undefined
        ? { rawInput: tracked.data.rawInput }
        : {}),
    },
  };
}

/** A location entry no path can be read from, so the changed paths of a request carrying it are unknown. */
const UNREADABLE_LOCATION: EffectAcpSchema.ToolCallLocation = { path: "" };

/**
 * The request with the changed paths of its tracked tool call added to its locations, so policy
 * reads one request and sees every path either of them named. `tracked` must be the call of the
 * session that sent the request. Paths the tracked call could not fully name stay unknown here.
 */
export function withTrackedChangedPaths(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  const seen = tracked?.changedPaths;
  if (seen === undefined || (seen !== "unknown" && seen.length === 0)) return params;
  const own: unknown = params.toolCall.locations;
  const locations =
    seen === "unknown" || (own !== undefined && own !== null && !Array.isArray(own))
      ? [UNREADABLE_LOCATION]
      : [...(params.toolCall.locations ?? []), ...seen.map((path) => ({ path }))];
  return { ...params, toolCall: { ...params.toolCall, locations } };
}

const TOOL_CALL_SESSION_UPDATES: ReadonlySet<unknown> = new Set([
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
]);

/**
 * What can still be read of a dropped notification that may have described a tool call: the
 * session and tool call it named, each absent when it is not a non-empty string. Undefined for
 * a notification of another method or of a kind that is not a tool call; a kind that cannot be
 * read counts, because it may have been one.
 */
export function unreadToolCallUpdate(
  method: string,
  payload: unknown,
): { readonly sessionId?: string; readonly toolCallId?: string } | undefined {
  if (method !== "session/update") return undefined;
  const update = isRecord(payload) ? payload.update : undefined;
  const kind = isRecord(update) ? update.sessionUpdate : undefined;
  if (typeof kind === "string" && !TOOL_CALL_SESSION_UPDATES.has(kind)) return undefined;
  const sessionId = isRecord(payload) ? payload.sessionId : undefined;
  const toolCallId = isRecord(update) ? update.toolCallId : undefined;
  return {
    ...(typeof sessionId === "string" && sessionId.length > 0 ? { sessionId } : {}),
    ...(typeof toolCallId === "string" && toolCallId.length > 0 ? { toolCallId } : {}),
  };
}

/** Past this many tool calls with an unread notification, every tool call counts as one. */
export const MAX_UNREAD_TOOL_CALLS = 4096;

/**
 * The tool calls of one provider session that had a notification dropped before it was read,
 * so the paths they changed are not all known. Entries are never removed.
 */
export interface AcpUnreadToolCalls {
  /**
   * Records the tool calls a dropped notification may have described. One that names no tool call
   * taints its whole session: the call it described may never have been tracked.
   */
  readonly add: (unread: { readonly sessionId?: string; readonly toolCallId?: string }) => void;
  readonly has: (sessionId: string, toolCallId: string) => boolean;
}

export function makeAcpUnreadToolCalls(): AcpUnreadToolCalls {
  // A notification whose session cannot be read is recorded for every session.
  const ANY_SESSION = Symbol("any session");
  const ANY_TOOL_CALL = Symbol("any tool call");
  const bySession = new Map<string | typeof ANY_SESSION, Set<string | typeof ANY_TOOL_CALL>>();
  let size = 0;
  const recorded = (session: string | typeof ANY_SESSION, toolCallId: string) => {
    const ids = bySession.get(session);
    return ids !== undefined && (ids.has(ANY_TOOL_CALL) || ids.has(toolCallId));
  };
  return {
    add: (unread) => {
      // Past the limit every tool call already counts as unread.
      if (size > MAX_UNREAD_TOOL_CALLS) return;
      const session = unread.sessionId ?? ANY_SESSION;
      const id = unread.toolCallId ?? ANY_TOOL_CALL;
      const ids = bySession.get(session);
      if (ids?.has(id) === true) return;
      size += 1;
      if (ids === undefined) bySession.set(session, new Set([id]));
      else ids.add(id);
    },
    has: (sessionId, toolCallId) =>
      size > MAX_UNREAD_TOOL_CALLS ||
      recorded(sessionId, toolCallId) ||
      recorded(ANY_SESSION, toolCallId),
  };
}

/** The tracked tool call as policy should read it when one of its notifications was dropped. */
export function withUnknownChangedPaths(
  tracked: AcpToolCallState | undefined,
  toolCallId: string,
): AcpToolCallState {
  return { ...(tracked ?? { toolCallId, data: {} }), changedPaths: "unknown" };
}

export function parsePermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionRequest {
  const toolCall = makeToolCallState(
    {
      toolCallId: params.toolCall.toolCallId,
      title: params.toolCall.title,
      kind: params.toolCall.kind,
      status: params.toolCall.status,
      rawInput: params.toolCall.rawInput,
      rawOutput: params.toolCall.rawOutput,
      content: params.toolCall.content,
      locations: params.toolCall.locations,
    },
    { fallbackStatus: "pending" },
  );
  const kind = normalizeToolKind(params.toolCall.kind) ?? "unknown";
  // The person approves the command or title as the agent sent it, so the card gets its edges too:
  // a trailing carriage return is part of what would run.
  const sentTitle = params.toolCall.title ?? undefined;
  const detail =
    (toolCall?.command === undefined
      ? undefined
      : (extractToolCallCommand(params.toolCall.rawInput, sentTitle, toolCall.kind, true) ??
        toolCall.command)) ??
    (toolCall?.title !== undefined && toolCall.title === sentTitle?.trim()
      ? sentTitle
      : toolCall?.title) ??
    toolCall?.detail ??
    (typeof params.sessionId === "string" ? `Session ${params.sessionId}` : undefined);
  return {
    kind,
    ...(detail ? { detail } : {}),
    ...(toolCall ? { toolCall } : {}),
  };
}

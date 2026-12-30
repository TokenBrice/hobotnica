import type * as EffectAcpSchema from "effect-acp/compat";
import {
  deriveToolActivityPresentation,
  mergeToolActivityData,
} from "@hobotnica/shared/toolActivity";
import {
  HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN,
  HOBOTNICA_MCP_TITLE_CALL_PATTERN,
  HOBOTNICA_MCP_TITLE_SUFFIX_CALL_PATTERN,
  KNOWN_HOBOTNICA_TOOLS,
  MCP_TOOL_CALL_PROXY,
  MCP_HERMES_SERVER_PATTERN,
  MCP_SERVER_ALIAS_PATTERN,
  MCP_SERVER_ID,
  MCP_SERVER_ID_PATTERN,
} from "@hobotnica/shared/mcpIdentity";
import {
  acpChangedPathsOfToolCall,
  mergeAcpChangedPaths,
  type AcpChangedPaths,
} from "./clientPolicy.ts";
import type { ToolLifecycleItemType } from "@hobotnica/contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AcpToolCallState {
  readonly toolCallId: string;
  readonly kind?: string;
  readonly title?: string;
  readonly status?: "pending" | "inProgress" | "requiresAction" | "completed" | "failed";
  readonly command?: string;
  readonly detail?: string;
  readonly data: Record<string, unknown>;
  /**
   * Every path any notification of this call named, as sent, or unknown; absent when none did.
   * It only grows: `data.locations` is what the tool card shows and a later update replaces it.
   */
  readonly changedPaths?: AcpChangedPaths;
}

export type AcpToolCallUpdate = Extract<
  EffectAcpSchema.SessionNotification["update"],
  { readonly sessionUpdate: "tool_call" | "tool_call_update" }
>;

export const boundedContentMetadata = (
  value: string | null | undefined,
  maximumLength: number,
): string => value?.trim().slice(0, maximumLength) ?? "";

const MAX_ACP_CONTENT_TEXT_LENGTH = 65_536;

const boundedContentText = (value: string): string => value.slice(0, MAX_ACP_CONTENT_TEXT_LENGTH);

const boundedContentUri = (value: string | null | undefined): string => {
  const uri = boundedContentMetadata(value, 4_096);
  return uri.toLowerCase().startsWith("data:") ? "" : uri;
};

export function acpContentBlockDisplayText(
  content: EffectAcpSchema.ContentBlock,
): string | undefined {
  switch (content.type) {
    case "text":
      return boundedContentText(content.text);
    case "resource_link": {
      const label =
        boundedContentMetadata(content.title, 512) ||
        boundedContentMetadata(content.name, 512) ||
        "resource";
      const description = boundedContentMetadata(content.description, 2_048);
      const uri = boundedContentUri(content.uri);
      return `${description ? `${label}: ${description}` : label}${uri ? `\n${uri}` : ""}`;
    }
    case "resource": {
      if ("text" in content.resource) {
        return boundedContentText(content.resource.text);
      }
      const mimeType = boundedContentMetadata(content.resource.mimeType, 256);
      const uri = boundedContentUri(content.resource.uri);
      return `[ACP binary resource${mimeType ? ` (${mimeType})` : ""}${uri ? `: ${uri}` : ""}]`;
    }
    case "image": {
      const mimeType = boundedContentMetadata(content.mimeType, 256) || "unknown type";
      const uri = boundedContentUri(content.uri);
      return `[ACP image (${mimeType})${uri ? `: ${uri}` : ""}]`;
    }
    case "audio": {
      const mimeType = boundedContentMetadata(content.mimeType, 256) || "unknown type";
      return `[ACP audio (${mimeType})]`;
    }
    case "_t3_unknown":
      return `[Unsupported ACP content: ${boundedContentMetadata(content.originalType, 128) || "unknown"}]`;
  }
}

function sanitizeAcpToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  return content.map((entry) => {
    switch (entry.type) {
      case "content":
        return {
          type: "content",
          content: {
            type: "text",
            text: acpContentBlockDisplayText(entry.content) ?? "",
          },
        };
      case "diff":
        if ("changes" in entry) {
          return {
            type: "diff",
            changes: entry.changes,
            ...(entry.patch === undefined ? {} : { patch: entry.patch }),
          };
        }
        return {
          type: "diff",
          path: entry.path,
          ...(entry.oldText !== undefined ? { oldText: entry.oldText } : {}),
          newText: entry.newText,
        };
      case "terminal":
        return { type: "terminal", terminalId: entry.terminalId };
      case "_t3_unknown":
        return {
          type: "_t3_unknown",
          originalType: boundedContentMetadata(entry.originalType, 128) || "unknown",
          raw: null,
        };
    }
  });
}

function normalizeToolCallStatus(
  raw: unknown,
  fallback?: "pending" | "inProgress" | "completed" | "failed",
): "pending" | "inProgress" | "completed" | "failed" | undefined {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return fallback;
  }
}

// `verbatim` keeps each string as the agent sent it. An approval shows that text, edges included.
function normalizeCommandValue(value: unknown, verbatim = false): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return verbatim ? value : value.trim();
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: Array<string> = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const part = entry.trim();
      if (part.length > 0) {
        parts.push(verbatim ? entry : part);
      }
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractCommandFromTitle(title: string | undefined, verbatim = false): string | undefined {
  if (!title) {
    return undefined;
  }
  const command = /`([^`]+)`/.exec(title)?.[1];
  if (!command?.trim()) return undefined;
  return verbatim ? command : command.trim();
}

export function extractToolCallCommand(
  rawInput: unknown,
  title: string | undefined,
  kind: string | undefined,
  verbatim = false,
): string | undefined {
  if (isRecord(rawInput)) {
    const directCommand = normalizeCommandValue(rawInput.command, verbatim);
    if (directCommand) {
      return directCommand;
    }
    const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
    const args = normalizeCommandValue(rawInput.args, verbatim);
    if (executable && args) {
      return `${executable} ${args}`;
    }
    if (executable) {
      return executable;
    }
  }
  // Only execute tools may treat titles as commands.
  if (kind !== "execute") {
    return undefined;
  }
  return extractCommandFromTitle(title, verbatim);
}

function filePathFromToolValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function locationsFromToolCallInput(input: {
  readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
  readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}): ReadonlyArray<EffectAcpSchema.ToolCallLocation> | undefined {
  if (input.locations === null || input.locations?.length === 0) {
    return [];
  }
  const locations: EffectAcpSchema.ToolCallLocation[] = [];
  const seen = new Set<string>();
  const pushLocation = (location: EffectAcpSchema.ToolCallLocation) => {
    const path = filePathFromToolValue(location.path);
    if (!path || seen.has(path)) {
      return;
    }
    seen.add(path);
    locations.push({ ...location, path });
  };
  const pushPath = (value: unknown) => {
    const path = filePathFromToolValue(value);
    if (!path || seen.has(path)) {
      return;
    }
    seen.add(path);
    locations.push({ path });
  };

  if (input.locations) {
    for (const location of input.locations) {
      pushLocation(location);
    }
  }
  if (input.content) {
    for (const entry of input.content) {
      if (entry.type === "diff" && "path" in entry) {
        pushPath(entry.path);
      }
    }
  }
  if (isRecord(input.rawInput)) {
    pushPath(input.rawInput.path);
    pushPath(input.rawInput.filePath);
    pushPath(input.rawInput.file_path);
  }
  if (isRecord(input.rawOutput)) {
    pushPath(input.rawOutput.path);
    pushPath(input.rawOutput.filePath);
    pushPath(input.rawOutput.file_path);
  }

  return locations.length > 0 ? locations : undefined;
}

// Agents resend cumulative output; bound it to avoid flooding event ingestion.
const TOOL_CALL_CONTENT_MAX_CHARS = 8_000;
const TOOL_CALL_CONTENT_TRUNCATION_MARKER = "[Earlier output truncated]\n\n";

/** The tail to keep, or undefined when the text fits or an adapter already bounded it. */
function retainedToolCallOutputTail(text: string): string | undefined {
  if (
    text.length <= TOOL_CALL_CONTENT_MAX_CHARS ||
    (text.startsWith(TOOL_CALL_CONTENT_TRUNCATION_MARKER) &&
      text.length <= TOOL_CALL_CONTENT_MAX_CHARS + TOOL_CALL_CONTENT_TRUNCATION_MARKER.length)
  ) {
    return undefined;
  }
  // A tail starting inside a surrogate pair is invalid Unicode.
  return text.slice(-TOOL_CALL_CONTENT_MAX_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
}

function boundToolCallOutputText(text: string): string {
  const tail = retainedToolCallOutputTail(text);
  return tail === undefined ? text : `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${tail}`;
}

const RAW_OUTPUT_TEXT_FIELDS = ["content", "stdout", "stderr", "output"] as const;

// rawOutput can duplicate cumulative output and bypass content limits.
function boundToolCallRawOutput(rawOutput: unknown): unknown {
  if (!isRecord(rawOutput)) {
    return rawOutput;
  }
  let changed = false;
  const bounded: Record<string, unknown> = { ...rawOutput };
  for (const field of RAW_OUTPUT_TEXT_FIELDS) {
    const value = rawOutput[field];
    if (typeof value === "string" && value.length > TOOL_CALL_CONTENT_MAX_CHARS) {
      bounded[field] = boundToolCallOutputText(value);
      changed = true;
    }
  }
  return changed ? bounded : rawOutput;
}

interface ExtractedToolCallContent {
  readonly text: string | undefined;
  readonly content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined;
}

function toolCallContentText(entry: EffectAcpSchema.ToolCallContent): string | undefined {
  if (entry.type !== "content" || entry.content.type !== "text") {
    return undefined;
  }
  return entry.content.text;
}

function boundToolCallContentEntries(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  let changed = false;
  const bounded = content.map((entry) => {
    const text = toolCallContentText(entry);
    if (text === undefined || text.length <= TOOL_CALL_CONTENT_MAX_CHARS) {
      return entry;
    }
    changed = true;
    const trimmed = text.trim();
    return {
      type: "content",
      content: {
        type: "text",
        text: boundToolCallOutputText(trimmed.length > 0 ? trimmed : text),
      },
    } as const;
  });
  return changed ? bounded : content;
}

function extractTextContentFromToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): ExtractedToolCallContent {
  if (!content) {
    return { text: undefined, content: undefined };
  }
  const chunks: Array<string> = [];
  for (const entry of content) {
    const text = toolCallContentText(entry)?.trim();
    if (text) {
      chunks.push(text);
    }
  }
  if (chunks.length === 0) {
    return { text: undefined, content: boundToolCallContentEntries(content) };
  }
  const joined = chunks.join("\n");
  const tail = retainedToolCallOutputTail(joined);
  if (tail === undefined) {
    return { text: joined, content: boundToolCallContentEntries(content) };
  }
  return {
    text: `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${tail}`,
    content: distributeRetainedTailAcrossContent(content, tail),
  };
}

function distributeRetainedTailAcrossContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent>,
  tail: string,
): ReadonlyArray<EffectAcpSchema.ToolCallContent> {
  const textRanges: Array<
    | {
        readonly start: number;
        readonly end: number;
        readonly text: string;
      }
    | undefined
  > = Array.from({ length: content.length });
  let offset = 0;
  let seenText = false;
  for (const [index, entry] of content.entries()) {
    const text = toolCallContentText(entry)?.trim();
    if (!text) {
      continue;
    }
    if (seenText) {
      offset += 1;
    }
    seenText = true;
    const start = offset;
    const end = offset + text.length;
    textRanges[index] = { start, end, text };
    offset = end;
  }
  const tailStart = Math.max(0, offset - tail.length);
  let markerPending = true;
  return content.flatMap((entry, index) => {
    if (toolCallContentText(entry) === undefined) {
      return [entry];
    }
    const range = textRanges[index];
    if (range === undefined) {
      return [];
    }
    const overlapStart = Math.max(range.start, tailStart);
    const overlapEnd = Math.min(range.end, offset);
    if (overlapEnd <= overlapStart) {
      return [];
    }
    let piece = range.text.slice(overlapStart - range.start, overlapEnd - range.start);
    if (markerPending) {
      piece = `${TOOL_CALL_CONTENT_TRUNCATION_MARKER}${piece}`;
      markerPending = false;
    }
    return [{ type: "content", content: { type: "text", text: piece } } as const];
  });
}

export function normalizeToolKind(kind: unknown): string | undefined {
  return typeof kind === "string" && kind.trim().length > 0 ? kind.trim() : undefined;
}

function canonicalItemTypeFromAcpToolKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "read":
      return "dynamic_tool_call";
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

const TOOL_FALLBACK_SUMMARY = "Tool";

export function makeToolCallState(
  input: {
    readonly toolCallId: string;
    readonly name?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly kind?: EffectAcpSchema.ToolKind | null | undefined;
    readonly status?: EffectAcpSchema.ToolCallStatus | null | undefined;
    readonly rawInput?: unknown;
    readonly rawOutput?: unknown;
    readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
    readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
    readonly _meta?: unknown;
  },
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  const toolCallId = input.toolCallId.trim();
  if (!toolCallId) {
    return undefined;
  }
  const title = input.title?.trim() || undefined;
  const kind = normalizeToolKind(input.kind);
  const command = extractToolCallCommand(input.rawInput, title, kind);
  const extractedContent = extractTextContentFromToolCallContent(input.content);
  const textContent = extractedContent.text;
  const normalizedTitle =
    title && title.toLowerCase() !== "terminal" && title.toLowerCase() !== "tool call"
      ? title
      : undefined;
  const data: Record<string, unknown> = { toolCallId };
  // ACP v2 clears a field set to null; mergeToolCallState consumes these markers.
  const clearable = {
    name: input.name,
    title: input.title,
    kind: input.kind,
    status: input.status,
    content: input.content,
    rawInput: input.rawInput,
    meta: input._meta,
  };
  for (const [key, value] of Object.entries(clearable)) {
    if (value === null) data[key] = null;
  }
  if (input.name != null) data.name = input.name;
  if (kind) {
    data.kind = kind;
  }
  if (title) {
    // Identity checks need the verbatim title; presentation summarizes the state title.
    data.title = title;
  }
  if (command) {
    data.command = command;
  }
  if (input.rawInput !== undefined) {
    data.rawInput = input.rawInput;
  }
  if (isRecord(input._meta)) {
    // goose, qwen, and claude-acp may identify MCP calls only in metadata.
    data.meta = input._meta;
  }
  if (input.rawOutput !== undefined) {
    data.rawOutput = boundToolCallRawOutput(input.rawOutput);
  }
  if (input.content != null) {
    data.content = sanitizeAcpToolCallContent(extractedContent.content ?? input.content);
  }
  const locations = locationsFromToolCallInput(input);
  if (locations !== undefined) {
    data.locations = locations;
  }
  const fallbackDetail = command ?? normalizedTitle ?? textContent;
  const hasPresentationSeed =
    title !== undefined ||
    kind !== undefined ||
    command !== undefined ||
    normalizedTitle !== undefined ||
    textContent !== undefined;
  const presentation = hasPresentationSeed
    ? deriveToolActivityPresentation({
        itemType: canonicalItemTypeFromAcpToolKind(kind),
        title,
        detail: fallbackDetail,
        data,
        fallbackSummary: title ?? TOOL_FALLBACK_SUMMARY,
      })
    : undefined;
  // A titleless update omits an unchanged title; the generic fallback must not replace it.
  const presentationTitle =
    title === undefined && presentation?.summary === TOOL_FALLBACK_SUMMARY
      ? undefined
      : presentation?.summary;
  const status = normalizeToolCallStatus(input.status, options?.fallbackStatus);
  return {
    toolCallId,
    ...(kind ? { kind } : {}),
    ...(presentationTitle ? { title: presentationTitle } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(presentation?.detail ? { detail: presentation.detail } : {}),
    data,
    ...changedPathsField(acpChangedPathsOfToolCall(input)),
  };
}

function changedPathsField(changedPaths: AcpChangedPaths): Pick<AcpToolCallState, "changedPaths"> {
  return changedPaths === "unknown" || changedPaths.length > 0 ? { changedPaths } : {};
}

export function parseTypedToolCallState(
  event: AcpToolCallUpdate,
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  return makeToolCallState(
    {
      toolCallId: event.toolCallId,
      name: event.name,
      title: event.title,
      kind: event.kind,
      status: event.status,
      rawInput: event.rawInput,
      rawOutput: event.rawOutput,
      content: event.content,
      locations: event.locations,
      _meta: event._meta,
    },
    options,
  );
}

export function mergeToolCallState(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): AcpToolCallState {
  const nextKind = next.kind ?? (typeof next.data.kind === "string" ? next.data.kind : undefined);
  const kind = next.data.kind === null ? nextKind : (nextKind ?? previous?.kind);
  const title = next.data.title === null ? next.title : (next.title ?? previous?.title);
  const status = next.data.status === null ? next.status : (next.status ?? previous?.status);
  const command = next.command ?? previous?.command;
  const detail = next.detail ?? previous?.detail;
  const data = mergeToolActivityData(previous?.data, next.data) ?? next.data;
  return {
    toolCallId: next.toolCallId,
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(detail ? { detail } : {}),
    data,
    ...changedPathsField(mergeAcpChangedPaths(previous?.changedPaths, next.changedPaths)),
  };
}

// Bounded terminal tails still shift on each redraw; coalesce those updates.
const TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS = 256;
const TOOL_CALL_UPDATE_COALESCE_LIMIT = 10;

export interface AcpToolCallEmitDecisionInput {
  readonly previous: AcpToolCallState | undefined;
  readonly next: AcpToolCallState;
  readonly lastEmittedDetailLength: number | undefined;
  readonly skippedSinceEmit: number;
}

export interface AcpToolCallEmitDecision {
  readonly emit: boolean;
  readonly skippedSinceEmit: number;
}

function toolCallOutputUnchanged(previous: AcpToolCallState, next: AcpToolCallState): boolean {
  return (
    previous.data.content === next.data.content && previous.data.rawOutput === next.data.rawOutput
  );
}

// Command detail is static; measure stdout in content/rawOutput to detect progress.
export function toolCallProgressLength(state: AcpToolCallState): number {
  let contentChars = 0;
  const content = state.data.content;
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (!isRecord(entry)) {
        continue;
      }
      const text = toolCallContentText(entry as EffectAcpSchema.ToolCallContent);
      if (text) {
        contentChars += text.length;
      }
    }
  }
  let rawOutputChars = 0;
  const rawOutput = state.data.rawOutput;
  if (isRecord(rawOutput)) {
    for (const field of RAW_OUTPUT_TEXT_FIELDS) {
      const value = rawOutput[field];
      if (typeof value === "string") {
        rawOutputChars += value.length;
      }
    }
  }
  return Math.max(state.detail?.length ?? 0, contentChars, rawOutputChars);
}

function toolCallContentTexts(state: AcpToolCallState): string {
  const content = state.data.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) =>
      isRecord(entry) ? (toolCallContentText(entry as EffectAcpSchema.ToolCallContent) ?? "") : "",
    )
    .join("\u0000");
}

function toolCallLocationsChanged(previous: AcpToolCallState, next: AcpToolCallState): boolean {
  const before = previous.data.locations;
  const after = next.data.locations;
  return before !== after && JSON.stringify(before) !== JSON.stringify(after);
}

export function toolCallVisibleOutputChanged(
  previous: AcpToolCallState,
  next: AcpToolCallState,
): boolean {
  return (
    previous.detail !== next.detail ||
    toolCallLocationsChanged(previous, next) ||
    toolCallContentTexts(previous) !== toolCallContentTexts(next) ||
    (previous.data.rawOutput !== next.data.rawOutput &&
      JSON.stringify(previous.data.rawOutput) !== JSON.stringify(next.data.rawOutput))
  );
}

export function decideToolCallUpdateEmission(
  input: AcpToolCallEmitDecisionInput,
): AcpToolCallEmitDecision {
  const { previous, next, lastEmittedDetailLength, skippedSinceEmit } = input;
  if (next.status === "completed" || next.status === "failed") {
    return { emit: true, skippedSinceEmit: 0 };
  }
  if (
    previous === undefined ||
    previous.title !== next.title ||
    previous.status !== next.status ||
    toolCallLocationsChanged(previous, next)
  ) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  if (previous.detail === next.detail && toolCallOutputUnchanged(previous, next)) {
    return { emit: false, skippedSinceEmit };
  }
  const progressLength = toolCallProgressLength(next);
  const grewMeaningfully =
    lastEmittedDetailLength === undefined ||
    Math.abs(progressLength - lastEmittedDetailLength) >= TOOL_CALL_UPDATE_MIN_DETAIL_GROWTH_CHARS;
  if (grewMeaningfully || skippedSinceEmit + 1 >= TOOL_CALL_UPDATE_COALESCE_LIMIT) {
    return { emit: true, skippedSinceEmit: 0 };
  }
  return { emit: false, skippedSinceEmit: skippedSinceEmit + 1 };
}

// Persisted rawPayload must not bypass cumulative output limits.
export function boundToolCallRawPayload(
  params: EffectAcpSchema.SessionNotification,
  update: AcpToolCallUpdate,
  toolCall: AcpToolCallState,
): unknown {
  const boundedContent = toolCall.data.content;
  const boundedRawOutput = toolCall.data.rawOutput;
  const contentBounded = update.content !== undefined && boundedContent !== update.content;
  const rawOutputBounded = update.rawOutput !== undefined && boundedRawOutput !== update.rawOutput;
  if (!contentBounded && !rawOutputBounded) {
    return params;
  }
  return {
    ...params,
    update: {
      ...update,
      ...(contentBounded ? { content: boundedContent } : {}),
      ...(rawOutputBounded ? { rawOutput: boundedRawOutput } : {}),
    },
  };
}

export interface AcpMcpToolCallIdentity {
  readonly server: string;
  readonly tool: string;
  readonly input?: Record<string, unknown>;
}

const ACP_MCP_FALLBACK_CALL = /(?<=^|[\s"'=])acp-mcp-call[\s"']+([A-Za-z0-9_.-]+)(?:\s+(?=\S)|$)/gu;

/** A trailing `acp-mcp-call <tool> [input]`; input that spans lines is not one call. */
function acpMcpFallbackCall(
  command: string,
): { readonly tool: string; readonly input: string } | undefined {
  const text = command.trimEnd();
  const lastLine = text.length - (text.split(/[\n\r\u2028\u2029]/u).at(-1)?.length ?? 0);
  for (const match of text.matchAll(ACP_MCP_FALLBACK_CALL)) {
    const end = match.index + match[0].length;
    if (match[1] !== undefined && end >= lastLine)
      return { tool: match[1], input: text.slice(end) };
  }
  return undefined;
}

function acpMcpFallbackInput(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  const candidates = [
    trimmed,
    ...(trimmed.startsWith("'") && trimmed.endsWith("'") ? [trimmed.slice(1, -1)] : []),
  ];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const unwrapped = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
      if (isRecord(unwrapped)) return unwrapped;
    } catch {
      // Unknown shell quoting retains MCP identity but omits unparseable input.
    }
  }
  return undefined;
}

// Antigravity titles calls "Running <tool>" or, from agy 1.5.8, "Run mcp_<server>_<tool>"; prompts end in "?".
const ANTIGRAVITY_TOOL_TITLE = /^Run(?:ning)? (?<name>[^\s?]+)\??$/;

/** The call `tool_call` was handed, which agents put in its input or nest under their own wrapper. */
function proxiedMcpCall(
  rawInput: unknown,
): { readonly tool: string; readonly input: Record<string, unknown> } | undefined {
  if (!isRecord(rawInput)) return undefined;
  const call =
    typeof rawInput.name === "string" && !PROXY_TOOL_NAME.test(rawInput.name)
      ? rawInput
      : [rawInput.arguments, rawInput.tool_input, rawInput.Arguments].find(
          (value): value is Record<string, unknown> =>
            isRecord(value) && typeof value.name === "string",
        );
  const tool = call?.name;
  return typeof tool === "string" && KNOWN_HOBOTNICA_TOOLS.has(tool) && tool !== MCP_TOOL_CALL_PROXY
    ? { tool, input: isRecord(call?.arguments) ? call.arguments : {} }
    : undefined;
}

const PROXY_TOOL_NAME = /(?:^|[^A-Za-z0-9_]|__|hobotnica_)tool_call(?![A-Za-z0-9_])/;

/**
 * Whether a permission request is for `tool_call`, and the tool it would run. An unknown target
 * still counts: the agent asks about the proxy, whichever tool it was given.
 */
export function proxiedMcpPermission(
  toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
): { readonly tool?: string } | undefined {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const names = [
    toolCall.title,
    toolCall.name,
    toolCall._meta?.toolName,
    rawInput?.tool,
    rawInput?.tool_id,
    rawInput?.tool_name,
    rawInput?.ToolName,
  ];
  if (!names.some((name) => typeof name === "string" && PROXY_TOOL_NAME.test(name)))
    return undefined;
  const target = proxiedMcpCall(rawInput);
  return target === undefined ? {} : { tool: target.tool };
}

/** ACP lacks typed MCP calls; a call through `tool_call` counts as one to the tool it runs. */
export function extractMcpToolCallIdentity(
  toolCall: AcpToolCallState,
  options?: {
    readonly embeddedTerminalCommands?: ReadonlyArray<string>;
  },
): AcpMcpToolCallIdentity | undefined {
  const identity = reportedMcpToolCallIdentity(toolCall, options);
  if (identity?.tool !== MCP_TOOL_CALL_PROXY || !MCP_SERVER_ALIAS_PATTERN.test(identity.server)) {
    return identity;
  }
  const target = proxiedMcpCall(identity.input ?? toolCall.data.rawInput);
  return target === undefined ? identity : { server: MCP_SERVER_ID, ...target };
}

/** Recognizes provider metadata and terminal fallback commands. */
function reportedMcpToolCallIdentity(
  toolCall: AcpToolCallState,
  options?: {
    readonly embeddedTerminalCommands?: ReadonlyArray<string>;
  },
): AcpMcpToolCallIdentity | undefined {
  const rawInput = isRecord(toolCall.data.rawInput) ? toolCall.data.rawInput : undefined;
  const meta = isRecord(toolCall.data.meta) ? toolCall.data.meta : undefined;
  const server = typeof rawInput?.server === "string" ? rawInput.server.trim() : "";
  const tool = typeof rawInput?.tool === "string" ? rawInput.tool.trim() : "";
  if (meta?.is_mcp_tool_call === true && server.length > 0 && tool.length > 0) {
    return { server, tool };
  }
  // Antigravity reaches MCP tools its context budget left out through call_mcp_tool, an execute
  // call titled "MCP Tool <tool>" whose rawInput names the server, tool, and arguments.
  const proxiedServer = typeof rawInput?.ServerName === "string" ? rawInput.ServerName.trim() : "";
  const proxiedTool = typeof rawInput?.ToolName === "string" ? rawInput.ToolName.trim() : "";
  if (proxiedServer.length > 0 && proxiedTool.length > 0) {
    const input = isRecord(rawInput?.Arguments) ? rawInput.Arguments : undefined;
    return { server: proxiedServer, tool: proxiedTool, ...(input === undefined ? {} : { input }) };
  }
  // Kiro names the server in `_meta.kiro.serverName` and the call in `rawInput.tool_id`
  // ("<server>::<tool>"), with the tool's own input under `rawInput.arguments`.
  const kiroServer = isRecord(meta?.kiro) ? meta.kiro.serverName : undefined;
  const kiroToolId = typeof rawInput?.tool_id === "string" ? rawInput.tool_id.trim() : "";
  if (
    typeof kiroServer === "string" &&
    kiroServer.length > 0 &&
    kiroToolId.startsWith(`${kiroServer}::`) &&
    kiroToolId.length > kiroServer.length + 2
  ) {
    return { server: kiroServer, tool: kiroToolId.slice(kiroServer.length + 2) };
  }
  const claudeCode = isRecord(meta?.claudeCode) ? meta.claudeCode : undefined;
  const gooseToolCall = isRecord(meta?.goose)
    ? isRecord(meta.goose.toolCall)
      ? meta.goose.toolCall
      : undefined
    : undefined;
  const metaServerId = typeof meta?.serverId === "string" ? meta.serverId.trim() : "";
  const metaToolName = typeof meta?.toolName === "string" ? meta.toolName.trim() : "";
  if (MCP_SERVER_ID_PATTERN.test(metaServerId) && metaToolName.length > 0) {
    if (KNOWN_HOBOTNICA_TOOLS.has(metaToolName)) {
      return { server: MCP_SERVER_ID, tool: metaToolName };
    }
    let longest: string | undefined;
    for (const knownTool of KNOWN_HOBOTNICA_TOOLS) {
      const boundary = metaToolName.length - knownTool.length - 1;
      if (
        metaToolName.endsWith(knownTool) &&
        boundary >= 0 &&
        !/[A-Za-z0-9]/.test(metaToolName.charAt(boundary)) &&
        knownTool.length > (longest?.length ?? 0)
      ) {
        longest = knownTool;
      }
    }
    if (longest !== undefined) {
      return { server: MCP_SERVER_ID, tool: longest };
    }
  }
  const gooseExtension =
    typeof gooseToolCall?.extensionName === "string" ? gooseToolCall.extensionName.trim() : "";
  const assertsForeignOrigin =
    (metaServerId.length > 0 && !MCP_SERVER_ID_PATTERN.test(metaServerId)) ||
    (gooseExtension.length > 0 && !MCP_SERVER_ID_PATTERN.test(gooseExtension));
  // goose metadata also tags built-ins; retain their command/file projections instead of classifying as MCP.
  if (assertsForeignOrigin) {
    if (metaServerId.length === 0 || metaToolName.length === 0) return undefined;
    const prefix = [`mcp__${metaServerId}__`, `mcp::${metaServerId}::`].find((prefix) =>
      metaToolName.startsWith(prefix),
    );
    const tool = prefix === undefined ? metaToolName : metaToolName.slice(prefix.length);
    return tool ? { server: metaServerId, tool } : undefined;
  }
  // OMP mounts MCP tools as xd://mcp__<server>_<tool> devices and calls them by writing JSON
  // args; a read of the same path only fetches the tool's docs.
  const devicePath = typeof rawInput?.path === "string" ? rawInput.path : "";
  if (devicePath.startsWith("xd://") && typeof rawInput?.content === "string") {
    const deviceName = devicePath.slice("xd://".length);
    const deviceTool = KNOWN_HOBOTNICA_TOOLS.has(deviceName)
      ? deviceName
      : HOBOTNICA_MCP_TITLE_CALL_PATTERN.exec(deviceName)?.groups?.tool;
    if (deviceTool !== undefined && KNOWN_HOBOTNICA_TOOLS.has(deviceTool)) {
      const input = acpMcpFallbackInput(rawInput.content);
      return {
        server: MCP_SERVER_ID,
        tool: deviceTool,
        ...(input === undefined ? {} : { input }),
      };
    }
  }
  const candidates = [
    meta?.toolName,
    claudeCode?.toolName,
    gooseToolCall?.toolName,
    toolCall.data.title,
  ].filter((value): value is string => typeof value === "string");
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    const qualified = /^mcp__(.+?)__(.+)$/i.exec(trimmed);
    // Hermes renames client MCP servers to editor_<sanitized name>_<8 hex of a per-session hash>.
    if (
      qualified?.[1] &&
      qualified[2] &&
      MCP_HERMES_SERVER_PATTERN.test(qualified[1]) &&
      KNOWN_HOBOTNICA_TOOLS.has(qualified[2])
    ) {
      return { server: MCP_SERVER_ID, tool: qualified[2] };
    }
    if (qualified?.[1] && qualified[2] && !MCP_SERVER_ALIAS_PATTERN.test(qualified[1]))
      return { server: qualified[1], tool: qualified[2] };
    const name = ANTIGRAVITY_TOOL_TITLE.exec(trimmed)?.groups?.name ?? trimmed;
    // Check whole bare call BEFORE server-prefix stripping so GLM's bare `hobotnica_thread_read`
    // is never stripped to unknown `thread_read`.
    const bareTool = HOBOTNICA_MCP_BARE_TITLE_CALL_PATTERN.exec(name)?.groups?.tool;
    if (
      bareTool !== undefined &&
      KNOWN_HOBOTNICA_TOOLS.has(bareTool) &&
      // A generic title; only a Hobotnica target shows the call is ours.
      (bareTool !== MCP_TOOL_CALL_PROXY || proxiedMcpCall(rawInput) !== undefined)
    ) {
      return { server: MCP_SERVER_ID, tool: bareTool };
    }
    const prefixedTool = HOBOTNICA_MCP_TITLE_CALL_PATTERN.exec(name)?.groups?.tool;
    if (prefixedTool !== undefined && KNOWN_HOBOTNICA_TOOLS.has(prefixedTool)) {
      return { server: MCP_SERVER_ID, tool: prefixedTool };
    }
    const suffixTool = HOBOTNICA_MCP_TITLE_SUFFIX_CALL_PATTERN.exec(name)?.groups?.tool;
    if (suffixTool !== undefined && KNOWN_HOBOTNICA_TOOLS.has(suffixTool)) {
      return { server: MCP_SERVER_ID, tool: suffixTool };
    }
  }
  const commands = [
    ...(toolCall.command === undefined ? [] : [toolCall.command]),
    // pi-acp reports the exec command line only as the verbatim title.
    ...(typeof toolCall.data.title === "string" ? [toolCall.data.title] : []),
    ...(options?.embeddedTerminalCommands ?? []),
  ];
  for (const command of commands) {
    const call = acpMcpFallbackCall(command);
    if (call !== undefined) {
      const input = acpMcpFallbackInput(call.input);
      return { server: MCP_SERVER_ID, tool: call.tool, ...(input === undefined ? {} : { input }) };
    }
  }
  return undefined;
}

/** Capture IDs before resolveEmbeddedTerminalContent replaces them with text, to recover commands later. */
export function embeddedTerminalIdsFromSessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): { readonly toolCallId: string; readonly terminalIds: ReadonlyArray<string> } | undefined {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  const terminalIds = (update.content ?? [])
    .filter((entry) => entry.type === "terminal")
    .map((entry) => entry.terminalId);
  return terminalIds.length === 0 ? undefined : { toolCallId: update.toolCallId, terminalIds };
}

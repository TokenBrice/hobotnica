import type {
  WireEditorId,
  WireModelSelection,
  WirePublicMessageDispatchCommand,
  WireSendableChatAttachment,
  WireProviderStatus,
  WireServerProviderModel,
} from "@hobotnica/contracts/cockpitWireTypes";

export function clipboardFiles(data: DataTransfer): File[] {
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

let fallbackIdCounter = 0;

export function resetCockpitHelpersForTest(): void {
  fallbackIdCounter = 0;
}

export function newClientId(prefix: string): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  fallbackIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${fallbackIdCounter.toString(36)}`;
}

export function isGitHobotnicaAvailable(
  availableEditors: ReadonlyArray<WireEditorId> | undefined,
): boolean {
  return availableEditors?.includes("githobotnica") === true;
}

export function resolvePreferredEditor(
  availableEditors: ReadonlyArray<WireEditorId> | undefined,
): WireEditorId {
  if (!availableEditors || availableEditors.length === 0) {
    return "file-manager";
  }
  const codeEditor = availableEditors.find(
    (editor) => editor !== "file-manager" && editor !== "githobotnica",
  );
  return (
    codeEditor ?? availableEditors.find((editor) => editor !== "githobotnica") ?? "file-manager"
  );
}

export function getAvailableModelsForProvider(
  provider: WireProviderStatus | null | undefined,
  cwd?: string | null,
): ReadonlyArray<WireServerProviderModel> {
  if (!provider) return [];
  if (cwd) {
    const ws = provider.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (ws?.models && ws.models.length > 0) {
      return ws.models;
    }
  }
  return provider.models;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  }
  return String(Math.round(tokens));
}

export function formatRelativeAge(
  isoOrMs: string | number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (isoOrMs == null) return "";
  const timestamp = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(timestamp)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

export type MarkdownLinkTarget =
  | { readonly kind: "thread"; readonly threadId: string }
  | {
      readonly kind: "editor";
      readonly path: string;
      readonly line?: number;
      readonly column?: number;
    }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "ignore" };

function parseLineColumnSuffix(rawPath: string): {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
} {
  let cleanPath = rawPath;
  let line: number | undefined;
  let column: number | undefined;

  const hashIndex = cleanPath.indexOf("#");
  if (hashIndex !== -1) {
    const fragment = cleanPath.slice(hashIndex + 1);
    cleanPath = cleanPath.slice(0, hashIndex);
    const hashLineMatch = /^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(fragment);
    if (hashLineMatch) {
      line = Number(hashLineMatch[1]);
      if (hashLineMatch[2]) column = Number(hashLineMatch[2]);
    }
  }

  if (line === undefined) {
    const colonMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(cleanPath);
    if (colonMatch && colonMatch[1]) {
      cleanPath = colonMatch[1];
      line = Number(colonMatch[2]);
      if (colonMatch[3]) column = Number(colonMatch[3]);
    }
  }

  return {
    path: cleanPath,
    ...(line !== undefined && Number.isFinite(line) ? { line } : {}),
    ...(column !== undefined && Number.isFinite(column) ? { column } : {}),
  };
}

export function parseMarkdownLinkTarget(
  rawHref: string,
  projectRoot?: string | null,
): MarkdownLinkTarget {
  const href = rawHref.trim();
  if (href.length === 0 || href.startsWith("#")) {
    return { kind: "ignore" };
  }

  // Mirrors parseThreadLinkHref in packages/shared/src/threadLinks.ts, which needs the Effect runtime.
  const hosted = /^https:\/\/app\.hobotnica\.local\/threads\/[\w%-]+\/([\w%-]+)$/u.exec(href);
  if (hosted) {
    try {
      const threadId = decodeURIComponent(hosted[1]!).trim();
      if (threadId.length > 0) return { kind: "thread", threadId };
    } catch {
      // A malformed escape is not a thread link; open it as the web URL it is.
    }
  }
  // Versioned links carry the id as written: ids can hold percent escapes of their own.
  const versioned = /^hobotnica-thread:\/\/(?:v1|v2\/[^/]+)\/(.+)$/iu.exec(href);
  if (versioned) return { kind: "thread", threadId: versioned[1]! };
  if (/^hobotnica-thread:\/\/v[12](?:\/|$)/iu.test(href)) return { kind: "ignore" };

  if (/^hobotnica-thread:\/\//i.test(href)) {
    const withoutScheme = href.replace(/^hobotnica-thread:\/\//i, "");
    const rawSegment = withoutScheme.split(/[/?#]/u)[0] ?? "";
    let threadId: string;
    try {
      threadId = decodeURIComponent(rawSegment).trim();
    } catch {
      return { kind: "ignore" };
    }
    return threadId.length > 0 ? { kind: "thread", threadId } : { kind: "ignore" };
  }

  if (/^https?:\/\//i.test(href)) {
    return { kind: "external", url: href };
  }

  if (/^file:\/\/\//i.test(href)) {
    const stripped = href.replace(/^file:\/\//i, "");
    const parsed = parseLineColumnSuffix(stripped);
    let decodedPath = parsed.path;
    try {
      decodedPath = decodeURIComponent(parsed.path);
    } catch {
      decodedPath = parsed.path;
    }
    return {
      kind: "editor",
      path: decodedPath,
      ...(parsed.line === undefined ? {} : { line: parsed.line }),
      ...(parsed.column === undefined ? {} : { column: parsed.column }),
    };
  }

  if (href.startsWith("/") || href.startsWith("./") || href.startsWith("../")) {
    const parsed = parseLineColumnSuffix(href);
    const resolvedPath =
      parsed.path.startsWith("/") || !projectRoot
        ? parsed.path
        : `${projectRoot.replace(/\/+$/u, "")}/${parsed.path.replace(/^\.\//u, "")}`;
    return {
      kind: "editor",
      path: resolvedPath,
      ...(parsed.line === undefined ? {} : { line: parsed.line }),
      ...(parsed.column === undefined ? {} : { column: parsed.column }),
    };
  }

  return { kind: "ignore" };
}

export type BuiltinSlashCommandName =
  | "clear"
  | "plan"
  | "default"
  | "stop"
  | "fork"
  | "settle"
  | "ultrathink";

const BUILTIN_SLASH_NAMES = new Set<string>([
  "clear",
  "plan",
  "default",
  "stop",
  "fork",
  "settle",
  "ultrathink",
]);

export function parseBuiltinSlashCommand(text: string): {
  readonly command: BuiltinSlashCommandName;
  readonly remainder: string;
} | null {
  const match = /^\s*\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || !match[1]) return null;
  const normalized = match[1].toLowerCase();
  if (!BUILTIN_SLASH_NAMES.has(normalized)) return null;
  return {
    command: normalized as BuiltinSlashCommandName,
    remainder: (match[2] ?? "").trim(),
  };
}

export type ActiveMessageAction = "queue" | "steer" | "restart";
export type ComposerSendIntent = "send" | ActiveMessageAction;

export function resolveComposerSendIntent(input: {
  readonly activeAction: ActiveMessageAction | null;
  readonly ctrlOrMeta: boolean;
}): ComposerSendIntent {
  if (input.activeAction === null) return "send";
  return input.ctrlOrMeta ? input.activeAction : "queue";
}

export interface ComposerSubmitPayload {
  readonly text: string;
  readonly attachments: ReadonlyArray<WireSendableChatAttachment>;
  readonly intent: ComposerSendIntent;
  readonly modelSelection: WireModelSelection | null;
  readonly freshContext: boolean;
  readonly outputSchema?: WirePublicMessageDispatchCommand["outputSchema"];
  readonly suppressedRosterIds?: ReadonlyArray<string>;
}

export function buildMessageDispatch(
  threadId: string,
  activeRunId: string | null,
  payload: ComposerSubmitPayload,
): WirePublicMessageDispatchCommand {
  const common = {
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: newClientId("cmd"),
    threadId,
    messageId: newClientId("msg"),
    text: payload.text,
    attachments: payload.attachments,
    ...(payload.modelSelection ? { modelSelection: payload.modelSelection } : {}),
    ...(payload.outputSchema === undefined ? {} : { outputSchema: payload.outputSchema }),
    ...(payload.freshContext ? { freshContext: true } : {}),
    ...(payload.suppressedRosterIds ? { suppressedRosterIds: payload.suppressedRosterIds } : {}),
  } as const;

  // Bind interruptions to the displayed run. deliveryIntent would retarget a newer run.
  if (activeRunId !== null) {
    if (payload.freshContext || payload.outputSchema !== undefined || payload.intent === "queue") {
      return { ...common, explicitQueue: true, dispatchMode: { type: "queue_after_active" } };
    }
    if (payload.intent === "steer" || payload.intent === "restart") {
      return {
        ...common,
        dispatchMode: {
          type: payload.intent === "restart" ? "restart_active" : "steer_active",
          targetRunId: activeRunId,
        },
      };
    }
  }
  return { ...common, dispatchMode: { type: "start_immediately" } };
}

export interface HtmlRenderMetadata {
  readonly attachmentId: string;
  readonly title: string;
  readonly height: number;
}

export function extractHtmlRenderMeta(output: unknown): HtmlRenderMetadata | null {
  if (typeof output !== "object" || output === null) return null;
  const candidate = (output as { readonly htmlRender?: unknown }).htmlRender;
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Readonly<Record<string, unknown>>;
  if (typeof record.attachmentId !== "string" || record.attachmentId.length === 0) return null;
  const title =
    typeof record.title === "string" && record.title.trim().length > 0
      ? record.title.trim()
      : "HTML Render";
  const rawHeight =
    typeof record.height === "number" && Number.isFinite(record.height) ? record.height : 320;
  return {
    attachmentId: record.attachmentId,
    title,
    height: clampHtmlFrameHeight(rawHeight),
  };
}

export function extractSentMessage(output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  const sent = (output as { readonly sentMessage?: unknown }).sentMessage;
  return typeof sent === "string" && sent.trim().length > 0 ? sent : null;
}

export function clampHtmlFrameHeight(height: number): number {
  return Math.min(4_000, Math.max(80, Math.ceil(height)));
}

export interface LightboxImage {
  readonly src: string;
  readonly name: string;
  readonly sourcePath?: string;
}

export interface ForwardedShortcutEvent {
  readonly key: string;
  readonly code: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

export const IS_MAC =
  typeof globalThis.navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(
    (globalThis.navigator as { readonly userAgentData?: { readonly platform?: string } })
      .userAgentData?.platform ??
      globalThis.navigator.platform ??
      globalThis.navigator.userAgent ??
      "",
  );

export function matchesLetterShortcut(
  shortcut: ForwardedShortcutEvent,
  letter: string,
  code: string,
): boolean {
  const lower = shortcut.key.toLowerCase();
  // Match printable ASCII keys by logical key (AZERTY-safe). Non-Latin layouts fall back to the physical code,
  // except for macOS Option-only chords where Option-composed glyphs (µ, ©, †) are real text input.
  if (/^[\x20-\x7e]$/.test(lower)) {
    return lower === letter;
  }
  const isMacOptionCompose = IS_MAC && shortcut.altKey && !shortcut.ctrlKey && !shortcut.metaKey;
  return !isMacOptionCompose && shortcut.code === code;
}

/** Whether a keyboard event target is a text-entry control that owns its own keys. */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

const EDITABLE_ANCESTOR_SELECTOR =
  'input,textarea,select,[contenteditable=""],[contenteditable="true"],[role="textbox"],[role="combobox"],[role="searchbox"]';

export interface BlockingModalState {
  readonly settingsModalOpen: boolean;
  readonly addProjectModalOpen: boolean;
  readonly commandPaletteOpen: boolean;
  readonly saveRosterTarget: unknown;
}

/** True when a top-level blocking modal dialog owns focus and keyboard input. */
export function hasBlockingModal(state: BlockingModalState): boolean {
  return (
    state.settingsModalOpen ||
    state.addProjectModalOpen ||
    state.commandPaletteOpen ||
    state.saveRosterTarget !== null
  );
}

export interface KeyEventLike {
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number };
  readonly key?: string;
  readonly keyCode?: number;
  readonly target?: EventTarget | null;
}

/** True during IME composition or dead-key entry (including legacy WebKitGTK/Chromium keyCode 229). */
export function isImeKeyEvent(event: KeyEventLike): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.key === "Process" ||
    event.key === "Dead" ||
    // Legacy Chromium/WebKitGTK IME keydown reports keyCode 229 even when isComposing is false.
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

function isEditableControl(target: EventTarget | null): boolean {
  if (isEditableElement(target)) return true;
  return target instanceof HTMLElement && target.closest(EDITABLE_ANCESTOR_SELECTOR) !== null;
}

/** True when a keyboard event belongs to IME composition or an editable/combobox control. */
export function isImeOrEditableKeyEvent(event: KeyEventLike): boolean {
  return (
    isImeKeyEvent(event) ||
    isEditableControl(event.target ?? null) ||
    isEditableControl(globalThis.document?.activeElement ?? null)
  );
}

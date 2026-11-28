import type {
  WireEditorId,
  WireModelSelection,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2UserInputQuestion,
  WireProviderStatus,
  WireProviderUserInputAnswers,
  WireSecretRequestAnswer,
  WireServerProviderModel,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";

import { resolveProviderVisualMeta, type CanonicalProviderKey } from "./providerOptions.ts";
import { selectNavProjectsWithThreads, type ShellState } from "./shellReducer.ts";

let fallbackIdCounter = 0;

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

export function deriveSettingsPath(
  keybindingsConfigPath: string | null | undefined,
): string | null {
  if (!keybindingsConfigPath || keybindingsConfigPath.trim().length === 0) {
    return null;
  }
  const trimmed = keybindingsConfigPath.trim();
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash === -1) return "settings.json";
  const sep = trimmed[lastSlash] ?? "/";
  return `${trimmed.slice(0, lastSlash)}${sep}settings.json`;
}

export function resolvePreferredEditor(
  availableEditors: ReadonlyArray<WireEditorId> | undefined,
): WireEditorId {
  if (!availableEditors || availableEditors.length === 0) {
    return "file-manager";
  }
  const codeEditor = availableEditors.find((editor) => editor !== "file-manager");
  return codeEditor ?? availableEditors[0] ?? "file-manager";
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

function isEnabledModelSelection(
  providers: ReadonlyArray<WireProviderStatus>,
  selection: WireModelSelection | null | undefined,
): selection is WireModelSelection {
  if (!selection) return false;
  const configuredProvider = providers.find(
    (provider) => provider.instanceId === selection.instanceId,
  );
  return configuredProvider === undefined || configuredProvider.enabled !== false;
}

export function pickDefaultModelSelection(
  providers: ReadonlyArray<WireProviderStatus>,
  settings: WireServerSettings | null,
  projectDefaultModelSelection?: WireModelSelection | null,
): WireModelSelection | null {
  if (isEnabledModelSelection(providers, projectDefaultModelSelection)) {
    return projectDefaultModelSelection;
  }
  if (isEnabledModelSelection(providers, settings?.defaultModelSelection)) {
    return settings.defaultModelSelection;
  }
  const readyProvider =
    providers.find(
      (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
    ) ?? providers.find((provider) => provider.enabled && provider.models.length > 0);
  if (!readyProvider) return null;
  const defaultModel =
    readyProvider.models.find((model) => model.isDefault) ?? readyProvider.models[0];
  if (!defaultModel) return null;
  return {
    instanceId: readyProvider.instanceId,
    model: defaultModel.slug,
  };
}

export function findProviderForCanonicalKey(
  providers: ReadonlyArray<WireProviderStatus>,
  key: CanonicalProviderKey,
): WireProviderStatus | null {
  return (
    providers.find((provider) => {
      const meta = resolveProviderVisualMeta(provider.driver || provider.instanceId);
      if (meta.key === key) return true;
      if (key === "glm") {
        const id = provider.instanceId.toLowerCase();
        const name = (provider.displayName ?? "").toLowerCase();
        return id.includes("glm") || name.includes("glm");
      }
      return false;
    }) ?? null
  );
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

export function selectNextNeedsYouThreadId(
  shell: ShellState,
  currentThreadId: string | null,
): string | null {
  const groups = [
    ...selectNavProjectsWithThreads(shell, "active"),
    ...selectNavProjectsWithThreads(shell, "settled"),
  ];
  const pendingIds: string[] = [];
  for (const group of groups) {
    for (const summary of group.threads) {
      if (summary.pendingOperatorActionCount > 0) {
        pendingIds.push(summary.thread.id);
      }
    }
  }
  if (pendingIds.length === 0) return null;
  if (currentThreadId === null) return pendingIds[0] ?? null;
  const currentIndex = pendingIds.indexOf(currentThreadId);
  if (currentIndex === -1) return pendingIds[0] ?? null;
  return pendingIds[(currentIndex + 1) % pendingIds.length] ?? null;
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

export type ComposerSendIntent = "send" | "queue" | "steer";

export function resolveComposerSendIntent(input: {
  readonly hasActiveRun: boolean;
  readonly ctrlOrMeta: boolean;
}): ComposerSendIntent {
  if (!input.hasActiveRun) return "send";
  return input.ctrlOrMeta ? "steer" : "queue";
}

export interface QuestionDraftAnswer {
  readonly selected: ReadonlyArray<string>;
  readonly customText: string;
}

export function createInitialQuestionDrafts(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
): Readonly<Record<string, QuestionDraftAnswer>> {
  const drafts: Record<string, QuestionDraftAnswer> = {};
  for (const question of questions) {
    const initial = question.initialAnswer?.trim() ?? "";
    if (initial.length === 0) {
      drafts[question.id] = { selected: [], customText: "" };
      continue;
    }
    const matchingOption = question.options.find(
      (opt) => opt.value === initial || opt.label === initial,
    );
    if (matchingOption !== undefined) {
      drafts[question.id] = {
        selected: [matchingOption.value ?? matchingOption.label],
        customText: "",
      };
    } else {
      drafts[question.id] = { selected: [], customText: initial };
    }
  }
  return drafts;
}

export function validateQuestionDrafts(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
  drafts: Readonly<Record<string, QuestionDraftAnswer>>,
): ReadonlyArray<string> {
  const missingIds: string[] = [];
  for (const question of questions) {
    const required = question.required ?? true;
    if (!required) continue;
    const draft = drafts[question.id];
    const hasSelected = (draft?.selected.length ?? 0) > 0;
    const hasCustom = (draft?.customText.trim().length ?? 0) > 0;
    if (!hasSelected && !hasCustom) {
      missingIds.push(question.id);
    }
  }
  return missingIds;
}

export interface BuildUserInputAnswersOptions {
  readonly responseMode?: "live" | "message";
}

export function buildUserInputAnswersPayload(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
  drafts: Readonly<Record<string, QuestionDraftAnswer>>,
  options?: BuildUserInputAnswersOptions,
): WireProviderUserInputAnswers {
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  for (const question of questions) {
    const draft = drafts[question.id] ?? { selected: [], customText: "" };
    const custom = draft.customText.trim();
    if (question.multiSelect) {
      const combined = custom.length > 0 ? [...draft.selected, custom] : [...draft.selected];
      if (combined.length > 0) {
        answers[question.id] = combined;
      } else if (options?.responseMode === "message" || question.required === false) {
        answers[question.id] = [];
      }
    } else if (custom.length > 0) {
      answers[question.id] = custom;
    } else if (draft.selected[0] !== undefined) {
      answers[question.id] = draft.selected[0];
    }
  }
  return answers;
}

export function buildSecretRequestAnswerPayload(
  item: Pick<WireOrchestrationV2SecretRequestTurnItem, "fields">,
  singleValue: string,
  fieldValues: Readonly<Record<string, string>>,
): WireSecretRequestAnswer | null {
  if (item.fields && item.fields.length > 0) {
    const values: Record<string, string> = {};
    for (const field of item.fields) {
      const raw = fieldValues[field.name] ?? "";
      if (raw.trim().length === 0) return null;
      values[field.name] = raw;
    }
    return { type: "save", values };
  }
  if (singleValue.trim().length === 0) return null;
  return { type: "save", secret: singleValue };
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

export type HtmlRenderBridgeEvent =
  | { readonly kind: "open-link"; readonly url: string; readonly rpcId?: string | number }
  | {
      readonly kind: "open-image";
      readonly images: ReadonlyArray<LightboxImage>;
      readonly index: number;
    }
  | { readonly kind: "size-changed"; readonly height: number }
  | { readonly kind: "keydown"; readonly shortcut: ForwardedShortcutEvent };

function isSafeExternalHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeLightboxImageUrl(raw: string): boolean {
  const normalized = raw.trim();
  if (
    /^\/api\/assets\/[^\s<>"]+$/i.test(normalized) &&
    !normalized.includes("..") &&
    !/%2e/i.test(normalized)
  ) {
    return true;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(normalized)) return true;
  return false;
}

export function matchesLetterShortcut(
  shortcut: ForwardedShortcutEvent,
  letter: string,
  code: string,
): boolean {
  const lower = shortcut.key.toLowerCase();
  // Match printable ASCII keys by logical key (AZERTY-safe), falling back to physical code for Option-composed or non-Latin glyphs.
  if (/^[\x20-\x7e]$/.test(lower)) {
    return lower === letter;
  }
  return shortcut.code === code;
}

export function isForwardedCockpitShortcut(ev: ForwardedShortcutEvent): boolean {
  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
    return (
      ev.code === "Digit1" ||
      ev.code === "Digit2" ||
      ev.code === "Digit3" ||
      ev.code === "Digit4" ||
      ev.code === "BracketRight" ||
      ev.key === "]" ||
      matchesLetterShortcut(ev, "c", "KeyC") ||
      matchesLetterShortcut(ev, "m", "KeyM") ||
      matchesLetterShortcut(ev, "p", "KeyP") ||
      matchesLetterShortcut(ev, "t", "KeyT") ||
      matchesLetterShortcut(ev, "u", "KeyU")
    );
  }
  if (
    (ev.ctrlKey || ev.metaKey) &&
    !ev.altKey &&
    !ev.shiftKey &&
    (matchesLetterShortcut(ev, "b", "KeyB") ||
      matchesLetterShortcut(ev, "k", "KeyK") ||
      matchesLetterShortcut(ev, ",", "Comma"))
  ) {
    return true;
  }
  return false;
}

export function parseHtmlRenderBridgeMessage(data: unknown): HtmlRenderBridgeEvent | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Readonly<Record<string, unknown>>;

  // JSON-RPC 2.0 protocol emitted by `injectHtmlRenderBootstrap` on the server.
  if (record.jsonrpc === "2.0" && typeof record.method === "string") {
    const params =
      typeof record.params === "object" && record.params !== null
        ? (record.params as Readonly<Record<string, unknown>>)
        : null;
    if (params === null) return null;

    if (record.method === "ui/open-link") {
      if (typeof params.url === "string" && isSafeExternalHttpUrl(params.url)) {
        const rpcId =
          typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
        return {
          kind: "open-link",
          url: params.url,
          ...(rpcId === undefined ? {} : { rpcId }),
        };
      }
      return null;
    }

    if (record.method === "ui/notifications/size-changed") {
      if (
        typeof params.height === "number" &&
        Number.isFinite(params.height) &&
        params.height > 0
      ) {
        return { kind: "size-changed", height: clampHtmlFrameHeight(params.height) };
      }
      return null;
    }

    if (record.method === "t3/notifications/open-image") {
      const clickedSrc = typeof params.src === "string" ? params.src : "";
      if (!isSafeLightboxImageUrl(clickedSrc)) return null;
      const clickedName =
        typeof params.name === "string" && params.name.trim().length > 0
          ? params.name.trim()
          : "Image";
      const gallery: LightboxImage[] = [];
      let index = 0;
      if (Array.isArray(params.images)) {
        for (const [pos, entry] of params.images.entries()) {
          if (typeof entry !== "object" || entry === null) continue;
          const img = entry as Readonly<Record<string, unknown>>;
          if (typeof img.src !== "string" || !isSafeLightboxImageUrl(img.src)) continue;
          if (pos === params.index) index = gallery.length;
          gallery.push({
            src: img.src,
            name:
              typeof img.name === "string" && img.name.trim().length > 0
                ? img.name.trim()
                : "Image",
          });
        }
      }
      return gallery.length > 0
        ? { kind: "open-image", images: gallery, index }
        : { kind: "open-image", images: [{ src: clickedSrc, name: clickedName }], index: 0 };
    }

    if (record.method === "t3/notifications/keydown") {
      if (typeof params.key === "string" && typeof params.code === "string") {
        const shortcut: ForwardedShortcutEvent = {
          key: params.key,
          code: params.code,
          altKey: params.altKey === true,
          ctrlKey: params.ctrlKey === true,
          metaKey: params.metaKey === true,
          shiftKey: params.shiftKey === true,
        };
        if (isForwardedCockpitShortcut(shortcut)) {
          return { kind: "keydown", shortcut };
        }
      }
      return null;
    }
    return null;
  }

  // Direct cockpit event fallback envelope (`{ type: "open-link" | "open-image" | "size-changed" | "keydown" }`).
  if (typeof record.type === "string") {
    if (
      record.type === "open-link" &&
      typeof record.url === "string" &&
      isSafeExternalHttpUrl(record.url)
    ) {
      return { kind: "open-link", url: record.url };
    }
    if (
      record.type === "size-changed" &&
      typeof record.height === "number" &&
      Number.isFinite(record.height) &&
      record.height > 0
    ) {
      return { kind: "size-changed", height: clampHtmlFrameHeight(record.height) };
    }
    if (
      record.type === "open-image" &&
      typeof record.src === "string" &&
      isSafeLightboxImageUrl(record.src)
    ) {
      const name =
        typeof record.name === "string" && record.name.trim().length > 0
          ? record.name.trim()
          : "Image";
      return { kind: "open-image", images: [{ src: record.src, name }], index: 0 };
    }
    if (
      record.type === "keydown" &&
      typeof record.key === "string" &&
      typeof record.code === "string"
    ) {
      const shortcut: ForwardedShortcutEvent = {
        key: record.key,
        code: record.code,
        altKey: record.altKey === true,
        ctrlKey: record.ctrlKey === true,
        metaKey: record.metaKey === true,
        shiftKey: record.shiftKey === true,
      };
      if (isForwardedCockpitShortcut(shortcut)) {
        return { kind: "keydown", shortcut };
      }
    }
  }

  return null;
}

export const COCKPIT_HTML_RENDER_THEME = {
  appearance: "dark" as const,
  variables: {
    "--background": "#0a0b0c",
    "--foreground": "#eaebed",
    "--muted": "#111214",
    "--muted-foreground": "#a8a9ac",
    "--card": "#111214",
    "--card-foreground": "#eaebed",
    "--popover": "#18191b",
    "--popover-foreground": "#eaebed",
    "--secondary": "#1f2022",
    "--secondary-foreground": "#eaebed",
    "--border": "#252629",
    "--input": "#2c2d31",
    "--ring": "#a28ee8",
    "--primary": "#eaebed",
    "--primary-foreground": "#0a0b0c",
    "--accent": "#a28ee8",
    "--accent-foreground": "#0a0b0c",
    "--accent-surface": "#1d192b",
    "--accent-surface-foreground": "#a28ee8",
    "--destructive": "#ed7473",
    "--destructive-foreground": "#ffffff",
    "--destructive-surface": "#291819",
    "--destructive-surface-foreground": "#ed7473",
    "--warning": "#ebb353",
    "--warning-foreground": "#1a1100",
    "--warning-surface": "#292114",
    "--warning-surface-foreground": "#ebb353",
    "--success": "#4cc98f",
    "--success-foreground": "#04140e",
    "--info": "#6db0f4",
    "--info-foreground": "#6db0f4",
    "--code-background": "#111214",
    "--code-foreground": "#eaebed",
    "--chart-1": "#a28ee8",
    "--chart-2": "#4cc98f",
    "--chart-3": "#6db0f4",
    "--chart-4": "#ebb353",
    "--chart-5": "#e0835a",
    "--chart-6": "#ed7473",
    "--radius": "0.5rem",
    "--font-sans":
      '"Hobotnica Sans", "Inter Variable", "Inter", "Adwaita Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
    "--font-mono":
      '"Hobotnica Mono", "JetBrains Mono", "SF Mono", "SFMono-Regular", Menlo, Consolas, ui-monospace, monospace',
  },
} as const;

export function buildCockpitHtmlRenderThemeFragment(): string {
  return `#t3-theme=${encodeURIComponent(JSON.stringify(COCKPIT_HTML_RENDER_THEME))}&t3-contain-scroll`;
}

export function buildCockpitHtmlRenderShortcutsMessage() {
  return {
    jsonrpc: "2.0" as const,
    method: "t3/notifications/shortcuts" as const,
    params: {
      shortcuts: [
        { key: "1", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "2", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "3", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "4", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "]", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "c", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "m", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "p", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "t", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "u", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "b", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: "b", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        { key: "k", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        { key: ",", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: ",", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
      ],
      blocked: [],
    },
  };
}

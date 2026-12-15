import type { Lang, Theme, ThemeSyntaxSettings } from "@pierre/highlights";

import {
  getCachedMarkdownSanitizer,
  loadMarkdownSanitizer,
  type MarkdownSanitizer,
} from "./sanitizeBridge.ts";

const decoder = new TextDecoder();

const SURFACE_CODE_BG = "#111214";
const PROSE_INK_FG = "#d5d6d8";
const COMMENT_AA_COLOR = "#8e9094";
const PUNCTUATION_AA_COLOR = "#93959a";

const AA_SYNTAX_COLOR_OVERRIDES: Readonly<Record<string, string>> = {
  comment: COMMENT_AA_COLOR,
  "comment.doc": COMMENT_AA_COLOR,
  "markup.strikethrough": COMMENT_AA_COLOR,
  "markup.quote": COMMENT_AA_COLOR,
  hint: COMMENT_AA_COLOR,
  punctuation: PUNCTUATION_AA_COLOR,
  "punctuation.bracket": PUNCTUATION_AA_COLOR,
  "punctuation.delimiter": PUNCTUATION_AA_COLOR,
  "punctuation.list_marker": PUNCTUATION_AA_COLOR,
  predictive: PUNCTUATION_AA_COLOR,
};

const AA_ANSI_COLOR_OVERRIDES: Readonly<Record<string, string>> = {
  "terminal.ansi.black": "#8a8b8f",
  "terminal.ansi.red": "#ed7473",
  "terminal.ansi.green": "#4cc98f",
  "terminal.ansi.yellow": "#ebb353",
  "terminal.ansi.blue": "#6db0f4",
  "terminal.ansi.magenta": "#e290f0",
  "terminal.ansi.cyan": "#68cdf2",
  "terminal.ansi.white": PROSE_INK_FG,
  "terminal.ansi.bright_black": PUNCTUATION_AA_COLOR,
  "terminal.ansi.bright_red": "#f28b8a",
  "terminal.ansi.bright_green": "#7be0ad",
  "terminal.ansi.bright_yellow": "#f5cb78",
  "terminal.ansi.bright_blue": "#8bc4fa",
  "terminal.ansi.bright_magenta": "#e8a8f4",
  "terminal.ansi.bright_cyan": "#8adcf7",
  "terminal.ansi.bright_white": "#eaebed",
};

export interface HighlightsEngine {
  readonly backend: "wasm";
  readonly isSupportedLanguage: (lang: string) => boolean;
  readonly highlightCodeToHtml: (code: string, lang?: string) => string;
}

export interface AnsiRenderer {
  readonly renderAnsiToHtml: (text: string) => string;
}

let pendingEngine: Promise<HighlightsEngine> | null = null;
let cachedEngine: HighlightsEngine | null = null;
let cachedAnsiRenderer: AnsiRenderer | null = null;
let resetGeneration = 0;

/**
 * Clones `pierre-dark-soft` and lifts dimmed syntax and ANSI tokens above WCAG AA
 * (>= 5.4:1) on `--surface-code` (`#111214`) while harmonizing with `#d5d6d8` prose.
 */
export function patchDarkSoftTheme(baseTheme: Theme): Theme {
  const baseSyntax = baseTheme.style.syntax ?? {};
  const patchedSyntax: Record<string, string | ThemeSyntaxSettings> = { ...baseSyntax };

  for (const [token, color] of Object.entries(AA_SYNTAX_COLOR_OVERRIDES)) {
    const existing = patchedSyntax[token];
    if (existing !== undefined && typeof existing === "object") {
      patchedSyntax[token] = { ...existing, color };
    } else {
      patchedSyntax[token] = { color };
    }
  }

  return {
    ...baseTheme,
    style: {
      ...baseTheme.style,
      ...AA_ANSI_COLOR_OVERRIDES,
      background: SURFACE_CODE_BG,
      "editor.background": SURFACE_CODE_BG,
      text: PROSE_INK_FG,
      "editor.foreground": PROSE_INK_FG,
      syntax: patchedSyntax,
    },
  };
}

function resolveLanguage(
  rawLang: string | undefined,
  isSupportedLanguage: (lang: string) => lang is Lang,
): Lang {
  const normalized = rawLang?.trim().toLowerCase() ?? "";
  if (normalized.length > 0 && isSupportedLanguage(normalized)) {
    return normalized;
  }
  return "plain";
}

export function getCachedHighlightsEngine(): HighlightsEngine | null {
  return cachedEngine;
}

export function resetHighlightsBridgeForTest(): void {
  resetGeneration += 1;
  pendingEngine = null;
  cachedEngine = null;
  cachedAnsiRenderer = null;
}

export function hasAnsiEscape(text: string): boolean {
  return text.includes("\u001b");
}

function createAnsiRenderer(
  engine: HighlightsEngine,
  sanitizeHtml: MarkdownSanitizer,
): AnsiRenderer {
  return {
    renderAnsiToHtml: (text) => sanitizeHtml(engine.highlightCodeToHtml(text, "ansi")),
  };
}

export function getCachedAnsiRenderer(): AnsiRenderer | null {
  if (cachedAnsiRenderer !== null) {
    return cachedAnsiRenderer;
  }
  const sanitizeHtml = getCachedMarkdownSanitizer();
  if (cachedEngine === null || sanitizeHtml === null) {
    return null;
  }
  cachedAnsiRenderer = createAnsiRenderer(cachedEngine, sanitizeHtml);
  return cachedAnsiRenderer;
}

/**
 * Lazily loads `@pierre/highlights` (WASM) + AA-patched `pierre-dark-soft` theme on first code
 * block render so initial cockpit startup pays zero syntax-highlighter cost.
 */
export function loadHighlightsEngine(): Promise<HighlightsEngine> {
  if (pendingEngine !== null) {
    return pendingEngine;
  }
  const generation = resetGeneration;
  const loading = Promise.all([
    import("@pierre/highlights"),
    import("@pierre/highlights/themes/pierre-dark-soft"),
    loadMarkdownSanitizer(),
  ])
    .then(([highlights, pierreDarkSoftModule, sanitizeHtml]): HighlightsEngine => {
      const darkSoftTheme = patchDarkSoftTheme(pierreDarkSoftModule.default);
      const engine: HighlightsEngine = {
        backend: "wasm",
        isSupportedLanguage: (lang) => highlights.isSupportedLanguage(lang.trim().toLowerCase()),
        highlightCodeToHtml: (code, lang) => {
          const resolvedLang = resolveLanguage(lang, highlights.isSupportedLanguage);
          const bytes = highlights.codeToHtml(code, {
            lang: resolvedLang,
            theme: darkSoftTheme,
          });
          return decoder.decode(bytes);
        },
      };
      if (generation === resetGeneration) {
        cachedEngine = engine;
        cachedAnsiRenderer = createAnsiRenderer(engine, sanitizeHtml);
      }
      return engine;
    })
    .catch((error: unknown) => {
      if (pendingEngine === loading) {
        pendingEngine = null;
      }
      throw error;
    });
  pendingEngine = loading;
  return loading;
}

/**
 * Lazily loads the ANSI SGR-to-HTML renderer backed by `@pierre/highlights`'s native `ansi` mode
 * and AA-patched terminal palette.
 */
export function loadAnsiRenderer(): Promise<AnsiRenderer> {
  if (cachedAnsiRenderer !== null) {
    return Promise.resolve(cachedAnsiRenderer);
  }
  const generation = resetGeneration;
  return Promise.all([loadHighlightsEngine(), loadMarkdownSanitizer()]).then(
    ([engine, sanitizeHtml]) => {
      const renderer = createAnsiRenderer(engine, sanitizeHtml);
      if (generation === resetGeneration) {
        cachedAnsiRenderer ??= renderer;
        return cachedAnsiRenderer;
      }
      return renderer;
    },
  );
}

export async function renderAnsiToHtml(text: string): Promise<string> {
  const renderer = getCachedAnsiRenderer() ?? (await loadAnsiRenderer());
  return renderer.renderAnsiToHtml(text);
}

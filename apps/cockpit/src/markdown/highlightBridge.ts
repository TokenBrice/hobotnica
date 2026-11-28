import type { Lang, Theme } from "@pierre/highlights";

const decoder = new TextDecoder();

export interface HighlightsEngine {
  readonly backend: "wasm";
  readonly isSupportedLanguage: (lang: string) => boolean;
  readonly highlightCodeToHtml: (code: string, lang?: string) => string;
}

let pendingEngine: Promise<HighlightsEngine> | null = null;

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

/**
 * Lazily loads `@pierre/highlights` (WASM) + dark theme on first code block render so
 * initial cockpit startup pays zero syntax-highlighter cost.
 */
export function loadHighlightsEngine(): Promise<HighlightsEngine> {
  if (pendingEngine !== null) {
    return pendingEngine;
  }
  const loading = Promise.all([
    import("@pierre/highlights"),
    import("@pierre/highlights/themes/pierre-dark"),
  ])
    .then(([highlights, pierreDarkModule]): HighlightsEngine => {
      const darkTheme: Theme = pierreDarkModule.default;
      return {
        backend: "wasm",
        isSupportedLanguage: (lang) => highlights.isSupportedLanguage(lang.trim().toLowerCase()),
        highlightCodeToHtml: (code, lang) => {
          const resolvedLang = resolveLanguage(lang, highlights.isSupportedLanguage);
          const bytes = highlights.codeToHtml(code, {
            lang: resolvedLang,
            theme: darkTheme,
          });
          return decoder.decode(bytes);
        },
      };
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

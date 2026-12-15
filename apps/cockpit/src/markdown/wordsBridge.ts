import type { RenderOptions } from "@pierre/words";

import { loadMarkdownSanitizer } from "./sanitizeBridge.ts";

const decoder = new TextDecoder();

export type MarkdownRenderOptions = Omit<RenderOptions, "frontmatter">;

export interface WordsMarkdownEngine {
  readonly backend: "wasm";
  readonly renderHtml: (markdown: string, options?: MarkdownRenderOptions) => string;
}

let pendingEngine: Promise<WordsMarkdownEngine> | null = null;
let cachedEngine: WordsMarkdownEngine | null = null;

export function getCachedWordsMarkdown(): WordsMarkdownEngine | null {
  return cachedEngine;
}

export function resetWordsMarkdownForTest(): void {
  pendingEngine = null;
  cachedEngine = null;
}

export function loadWordsMarkdown(): Promise<WordsMarkdownEngine> {
  if (pendingEngine !== null) {
    return pendingEngine;
  }
  const loading = Promise.all([import("@pierre/words"), loadMarkdownSanitizer()])
    .then(([words]): WordsMarkdownEngine => {
      const engine: WordsMarkdownEngine = {
        backend: "wasm",
        renderHtml: (markdown, options) => {
          const bytes =
            options === undefined
              ? words.renderToHtml(markdown)
              : words.renderToHtml(markdown, options);
          return decoder.decode(bytes);
        },
      };
      cachedEngine = engine;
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

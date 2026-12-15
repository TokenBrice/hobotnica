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
let resetGeneration = 0;

export function getCachedWordsMarkdown(): WordsMarkdownEngine | null {
  return cachedEngine;
}

export function resetWordsMarkdownForTest(): void {
  resetGeneration += 1;
  pendingEngine = null;
  cachedEngine = null;
}

export function loadWordsMarkdown(): Promise<WordsMarkdownEngine> {
  if (pendingEngine !== null) {
    return pendingEngine;
  }
  const generation = resetGeneration;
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
      if (generation === resetGeneration) cachedEngine = engine;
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

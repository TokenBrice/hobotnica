import type { RenderOptions } from "@pierre/words";

const decoder = new TextDecoder();

export type MarkdownRenderOptions = Omit<RenderOptions, "frontmatter">;

export interface WordsMarkdownEngine {
  readonly backend: "wasm";
  readonly renderHtml: (markdown: string, options?: MarkdownRenderOptions) => string;
}

let pendingEngine: Promise<WordsMarkdownEngine> | null = null;

export function loadWordsMarkdown(): Promise<WordsMarkdownEngine> {
  if (pendingEngine !== null) {
    return pendingEngine;
  }
  const loading = import("@pierre/words")
    .then((words): WordsMarkdownEngine => ({
      backend: "wasm",
      renderHtml: (markdown, options) => {
        const bytes =
          options === undefined
            ? words.renderToHtml(markdown)
            : words.renderToHtml(markdown, options);
        return decoder.decode(bytes);
      },
    }))
    .catch((error: unknown) => {
      if (pendingEngine === loading) {
        pendingEngine = null;
      }
      throw error;
    });
  pendingEngine = loading;
  return loading;
}

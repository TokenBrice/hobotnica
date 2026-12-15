export interface LocalMarkdownMedia {
  readonly path: string;
  readonly mediaKind: "image" | "video" | "audio";
  readonly alt: string;
}

export type MarkdownSanitizer = {
  (html: string): string;
  (html: string, media: WeakMap<Element, LocalMarkdownMedia>): string | DocumentFragment;
};

let pendingSanitizer: Promise<MarkdownSanitizer> | null = null;
let cachedSanitizer: MarkdownSanitizer | null = null;

/** Escape plain text for safe inclusion in HTML markup. */
export function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function getCachedMarkdownSanitizer(): MarkdownSanitizer | null {
  return cachedSanitizer;
}

export function resetMarkdownSanitizerForTest(): void {
  pendingSanitizer = null;
  cachedSanitizer = null;
}

/**
 * Lazily loads DOMPurify + cockpit sanitization hooks off the initial entry bundle.
 */
export function loadMarkdownSanitizer(): Promise<MarkdownSanitizer> {
  if (cachedSanitizer !== null) {
    return Promise.resolve(cachedSanitizer);
  }
  if (pendingSanitizer !== null) {
    return pendingSanitizer;
  }
  const loading = import("./sanitizeHtml.ts")
    .then((mod): MarkdownSanitizer => {
      function fn(html: string): string;
      function fn(
        html: string,
        media: WeakMap<Element, LocalMarkdownMedia>,
      ): string | DocumentFragment;
      function fn(html: string, media?: WeakMap<Element, LocalMarkdownMedia>) {
        return media ? mod.sanitizeMarkdownMediaHtml(html, media) : mod.sanitizeMarkdownHtml(html);
      }
      cachedSanitizer = fn;
      return fn;
    })
    .catch((error: unknown) => {
      if (pendingSanitizer === loading) {
        pendingSanitizer = null;
      }
      throw error;
    });
  pendingSanitizer = loading;
  return loading;
}

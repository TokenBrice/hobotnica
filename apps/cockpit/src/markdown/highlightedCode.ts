import { useEffect, useState } from "react";

import type { HighlightsEngine } from "./highlightBridge.ts";
import { escapeHtmlText, getCachedMarkdownSanitizer } from "./sanitizeBridge.ts";

// Only a dynamic import may reach the bridge here, so the highlighter stays in its lazy chunk.
let loadedBridge: typeof import("./highlightBridge.ts") | null = null;

function getLoadedHighlightsEngine(): HighlightsEngine | null {
  return loadedBridge?.getCachedHighlightsEngine() ?? null;
}

async function loadLazyHighlightsEngine(): Promise<HighlightsEngine> {
  loadedBridge ??= await import("./highlightBridge.ts");
  return loadedBridge.loadHighlightsEngine();
}

/** The syntax highlighter, loaded on first enabled use; null while disabled, loading or failed. */
export function useHighlightsEngine(enabled: boolean): HighlightsEngine | null {
  const [engine, setEngine] = useState(getLoadedHighlightsEngine);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- lazily loads highlightBridge and the WASM syntax highlighter on cold first use
  useEffect(() => {
    if (!enabled || engine !== null) return;
    let cancelled = false;
    void loadLazyHighlightsEngine()
      .then((loaded) => {
        if (!cancelled) setEngine(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, engine]);

  return enabled ? (engine ?? getLoadedHighlightsEngine()) : null;
}

/** Sanitizes markup, or escapes it to plain text while the sanitizer is not loaded. */
export function sanitizeHtmlFailClosed(rawHtml: string): string {
  const sanitize = getCachedMarkdownSanitizer();
  return sanitize !== null ? sanitize(rawHtml) : escapeHtmlText(rawHtml);
}

/**
 * Splits sanitized highlighter output into one self-contained HTML slice per source line. Returns
 * null when there is no code element, or when its text differs from `expectedSource` because the
 * grammar stripped characters (for example ANSI escape sequences).
 */
export function splitHighlightedCodeLines(
  sanitizedPreHtml: string,
  expectedSource?: string,
): ReadonlyArray<string> | null {
  if (typeof globalThis.DOMParser === "undefined") return null;
  const doc = new globalThis.DOMParser().parseFromString(sanitizedPreHtml, "text/html");
  const codeEl = doc.body.querySelector("code");
  if (!codeEl) return null;
  if (expectedSource !== undefined && codeEl.textContent !== expectedSource) return null;

  const lines: string[] = [""];
  const appendText = (text: string, openTag: string, closeTag: string) => {
    for (const [index, part] of text.split("\n").entries()) {
      if (index > 0) lines.push("");
      if (part.length > 0)
        lines[lines.length - 1] += `${openTag}${escapeHtmlText(part)}${closeTag}`;
    }
  };
  const appendNode = (node: Node) => {
    if (node.nodeType === 3) {
      appendText(node.textContent ?? "", "", "");
    } else if (node.nodeName.toLowerCase() === "span") {
      const style = (node as Element).getAttribute("style");
      const openTag = style ? `<span style="${escapeHtmlText(style)}">` : "<span>";
      appendText(node.textContent ?? "", openTag, "</span>");
    } else {
      node.childNodes.forEach((child) => appendNode(child));
    }
  };
  codeEl.childNodes.forEach((child) => appendNode(child));
  return lines;
}

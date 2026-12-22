import { beforeEach, describe, expect, it } from "vite-plus/test";

import { sanitizeHtmlFailClosed, splitHighlightedCodeLines } from "./highlightedCode.ts";
import { loadMarkdownSanitizer, resetMarkdownSanitizerForTest } from "./sanitizeBridge.ts";

describe("highlightedCode", () => {
  beforeEach(() => resetMarkdownSanitizerForTest());

  it("escapes markup until the sanitizer has loaded, then sanitizes it", async () => {
    const raw = '<pre onclick="x()"><code>a</code></pre>';
    expect(sanitizeHtmlFailClosed(raw)).not.toContain("<");
    await loadMarkdownSanitizer();
    expect(sanitizeHtmlFailClosed(raw)).toBe("<pre><code>a</code></pre>");
  });

  it("splits lines inside spans, nested wrappers and blank lines, and re-escapes text", () => {
    const html =
      '<pre><code><div>a &lt; b\n\n<span style="color:red">/* x\ny */</span></div><span>z</span></code></pre>';
    expect(splitHighlightedCodeLines(html)).toEqual([
      "a &lt; b",
      "",
      '<span style="color:red">/* x</span>',
      '<span style="color:red">y */</span><span>z</span>',
    ]);
  });

  it("rejects output without a code element or whose text differs from the expected source", () => {
    expect(splitHighlightedCodeLines("<pre>a</pre>")).toBeNull();
    expect(splitHighlightedCodeLines("<code>red</code>", "\u001b[31mred")).toBeNull();
    expect(splitHighlightedCodeLines("<code>red</code>", "red")).toEqual(["red"]);
  });
});

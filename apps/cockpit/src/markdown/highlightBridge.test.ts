import { describe, expect, it } from "vite-plus/test";

import { loadHighlightsEngine } from "./highlightBridge.ts";

describe("highlightBridge", () => {
  it("lazily loads @pierre/highlights and highlights TypeScript with plain fallback", async () => {
    const engine = await loadHighlightsEngine();

    expect(engine.backend).toBe("wasm");
    expect(engine.isSupportedLanguage("ts")).toBe(true);
    expect(engine.isSupportedLanguage("definitely-not-a-lang")).toBe(false);

    const tsHtml = engine.highlightCodeToHtml("const arms: number = 8;", "ts");
    expect(tsHtml).toContain("<pre");
    expect(tsHtml).toContain("arms");

    const fallbackHtml = engine.highlightCodeToHtml("plain output", "unknown-lang");
    expect(fallbackHtml).toContain("plain output");
  });
});

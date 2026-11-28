import { describe, expect, it } from "vite-plus/test";

import {
  getCachedAnsiRenderer,
  getCachedHighlightsEngine,
  hasAnsiEscape,
  loadAnsiRenderer,
  loadHighlightsEngine,
  patchDarkSoftTheme,
  renderAnsiToHtml,
} from "./highlightBridge.ts";

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "").slice(0, 6);
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("highlightBridge", () => {
  it("lazily loads @pierre/highlights, caches the engine synchronously, and highlights TypeScript with plain fallback", async () => {
    const engine = await loadHighlightsEngine();

    expect(getCachedHighlightsEngine()).toBe(engine);
    expect(getCachedAnsiRenderer()).not.toBeNull();
    expect(engine.backend).toBe("wasm");
    expect(engine.isSupportedLanguage("ts")).toBe(true);
    expect(engine.isSupportedLanguage("ansi")).toBe(true);
    expect(engine.isSupportedLanguage("definitely-not-a-lang")).toBe(false);

    const tsHtml = engine.highlightCodeToHtml("// aa comment\nconst arms: number = 8;", "ts");
    expect(tsHtml).toContain("<pre");
    expect(tsHtml).toContain("arms");
    expect(tsHtml).toContain("#8e9094");
    expect(tsHtml).toContain("#93959a");
    expect(tsHtml).not.toContain("#636363");
    expect(tsHtml).not.toContain("#737373");

    const fallbackHtml = engine.highlightCodeToHtml("plain output", "unknown-lang");
    expect(fallbackHtml).toContain("plain output");
  });

  it("patches pierre-dark-soft so every syntax and ANSI token meets WCAG AA (>= 5.4:1) on #111214 without mutating the source theme", async () => {
    const baseModule = await import("@pierre/highlights/themes/pierre-dark-soft");
    const baseTheme = baseModule.default;
    const patched = patchDarkSoftTheme(baseTheme);

    expect(patched).not.toBe(baseTheme);
    expect(baseTheme.style.syntax?.comment).toEqual({ color: "#636363" });

    const syntax = patched.style.syntax ?? {};
    for (const [token, setting] of Object.entries(syntax)) {
      const color = typeof setting === "string" ? setting : setting.color;
      if (!color || !color.startsWith("#")) continue;
      expect(
        contrastRatio(color, "#111214"),
        `expected syntax token "${token}" (${color}) >= 5.4:1 on #111214`,
      ).toBeGreaterThanOrEqual(5.4);
    }

    for (const [key, value] of Object.entries(patched.style)) {
      if (!key.startsWith("terminal.ansi.") || typeof value !== "string") continue;
      expect(
        contrastRatio(value, "#111214"),
        `expected ANSI color "${key}" (${value}) >= 5.4:1 on #111214`,
      ).toBeGreaterThanOrEqual(5.4);
    }
  });

  it("renders ANSI SGR escape sequences safely to sanitized HTML", async () => {
    expect(hasAnsiEscape("plain text")).toBe(false);
    expect(hasAnsiEscape("\u001b[32mPASS\u001b[0m")).toBe(true);

    const renderer = await loadAnsiRenderer();
    const html = renderer.renderAnsiToHtml(
      "\u001b[32mPASS\u001b[0m \u001b[1;31m<script>alert(1)</script>\u001b[0m",
    );

    expect(html).toContain("PASS");
    expect(html).toContain("#4cc98f");
    expect(html).toContain("#ed7473");
    expect(html).toContain("font-weight:bold");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const directHtml = await renderAnsiToHtml("\u001b[34minfo\u001b[0m");
    expect(directHtml).toContain("#6db0f4");
    expect(directHtml).toContain("info");

    const reverseHtml = renderer.renderAnsiToHtml("\u001b[7;31mFAIL\u001b[0m");
    expect(reverseHtml).toContain("FAIL");
    expect(reverseHtml).toContain("background-color:");
  });
});

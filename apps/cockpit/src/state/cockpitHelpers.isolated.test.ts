import { afterEach, describe, expect, it, vi } from "vite-plus/test";

describe("matchesLetterShortcut physical-code fallback", () => {
  const optionM = {
    key: "µ",
    code: "KeyM",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  };
  const cyrillicM = { ...optionM, key: "ь" };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const loadWithPlatform = async (platform: string) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { platform, userAgent: platform });
    return import("./cockpitHelpers.ts");
  };

  it("falls back to event.code for non-Latin glyphs off macOS", async () => {
    const helpers = await loadWithPlatform("Linux x86_64");
    expect(helpers.IS_MAC).toBe(false);
    expect(helpers.matchesLetterShortcut(cyrillicM, "m", "KeyM")).toBe(true);
    expect(helpers.matchesLetterShortcut(optionM, "m", "KeyM")).toBe(true);
    expect(helpers.matchesLetterShortcut({ ...optionM, key: "," }, "m", "KeyM")).toBe(false);
  });

  it("never hijacks macOS Option-composed accents through the physical code", async () => {
    const helpers = await loadWithPlatform("MacIntel");
    expect(helpers.IS_MAC).toBe(true);
    expect(helpers.matchesLetterShortcut(optionM, "m", "KeyM")).toBe(false);
    expect(helpers.matchesLetterShortcut(cyrillicM, "m", "KeyM")).toBe(false);
    expect(helpers.matchesLetterShortcut({ ...optionM, key: "M" }, "m", "KeyM")).toBe(true);
  });

  it("keeps Cmd/Ctrl chords on macOS non-Latin layouts working through the physical code", async () => {
    const helpers = await loadWithPlatform("MacIntel");
    const cyrillicK = { key: "л", code: "KeyK", shiftKey: false };
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, altKey: false, ctrlKey: false, metaKey: true },
        "k",
        "KeyK",
      ),
    ).toBe(true);
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, altKey: false, ctrlKey: true, metaKey: false },
        "k",
        "KeyK",
      ),
    ).toBe(true);
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, key: "˚", altKey: true, ctrlKey: false, metaKey: false },
        "k",
        "KeyK",
      ),
    ).toBe(false);
  });
});

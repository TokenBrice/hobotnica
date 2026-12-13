import type { WireServerTheme } from "@hobotnica/contracts/cockpitWireTypes";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { COCKPIT_HTML_RENDER_THEME, HtmlRenderFrame } from "../components/HtmlRenderFrame.tsx";
import { useCockpitStore } from "./cockpitStore.ts";
import { PERSISTENCE_KEYS, type StorageLike } from "./localPersistence.ts";
import {
  applyCachedThemeBeforeMount,
  loadObsidianStylesheet,
  mergeHtmlRenderThemeVariables,
  resetThemeSyncForTest,
  sanitizeThemeTokenMap,
  syncServerTheme,
} from "./themeSync.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const CORE_CAELESTIA_TOKENS = {
  "--surface-canvas": "#141218",
  "--surface-panel": "#1d1b20",
  "--surface-rail": "#0f0d13",
  "--ink-primary": "#e6e1e5",
  "--ink-secondary": "#cac4d0",
  "--accent-primary": "#d0bcff",
  "--accent-primary-foreground": "#381e72",
} as const;

describe("themeSync and live HtmlRenderFrame re-theming", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetThemeSyncForTest();
  });

  afterEach(() => {
    resetThemeSyncForTest();
  });

  it("validates cached Caelestia tokens before mount, rejecting url(), bad keys, control chars, and non-6-digit hex", () => {
    const storage = makeMemoryStorage({
      [PERSISTENCE_KEYS.themeCache]: JSON.stringify({
        active: "caelestia",
        schemeName: "Dynamic Dark",
        tokens: {
          ...CORE_CAELESTIA_TOKENS,
          "--surface-hover": "rgba(230, 225, 229, 0.08)",
          "--bad-url": "url(https://evil.example/a.png)",
          "--bad-ctrl": "#141218\n; background: red",
          "--bad-rgb": "rgb(300, 0, 0)",
          "--bad-hex-5": "#12345",
          "background-color": "#141218",
          "--UPPERCASE": "#141218",
          "--proto-test": "var(--surface-canvas)",
        },
      }),
    });

    const applied = applyCachedThemeBeforeMount({
      storage,
      root: document.documentElement,
    });

    expect(applied?.schemeName).toBe("Dynamic Dark");
    expect(applied?.tokens).toEqual({
      ...CORE_CAELESTIA_TOKENS,
      "--surface-hover": "rgba(230, 225, 229, 0.08)",
    });
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#141218");
    expect(document.documentElement.style.getPropertyValue("--surface-hover")).toBe(
      "rgba(230, 225, 229, 0.08)",
    );
    expect(document.documentElement.style.getPropertyValue("--bad-url")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--bad-ctrl")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--bad-hex-5")).toBe("");
    expect(document.documentElement.style.getPropertyValue("background-color")).toBe("");

    expect(
      sanitizeThemeTokenMap({
        "--ok-6": "#aabbcc",
        "--ok-rgba": "rgba(10, 20, 30, 0.5)",
        "--bad-hex-3": "#abc",
        "--bad-hex-4": "#abcd",
        "--bad-hex-5": "#12345",
        "--bad-hex-7": "#1234567",
        "--bad-hex-8": "#112233cc",
        "--bad-expr": "expression(alert(1))",
        "--bad-alpha": "rgba(10, 20, 30, 2.5)",
      }),
    ).toEqual({
      "--ok-6": "#aabbcc",
      "--ok-rgba": "rgba(10, 20, 30, 0.5)",
    });
  });

  it("rejects incomplete or corrupt cached palettes pre-mount and falls back cleanly to Nightrunner", () => {
    const missingCoreKeyStorage = makeMemoryStorage({
      [PERSISTENCE_KEYS.themeCache]: JSON.stringify({
        active: "caelestia",
        schemeName: "Partial Cache",
        tokens: {
          "--surface-canvas": "#141218",
          "--surface-panel": "#1d1b20",
        },
      }),
    });

    const partialResult = applyCachedThemeBeforeMount({
      storage: missingCoreKeyStorage,
      root: document.documentElement,
    });
    expect(partialResult).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--surface-panel")).toBe("");

    const corruptCoreValueStorage = makeMemoryStorage({
      [PERSISTENCE_KEYS.themeCache]: JSON.stringify({
        active: "caelestia",
        schemeName: "Corrupt Hex Cache",
        tokens: {
          ...CORE_CAELESTIA_TOKENS,
          "--ink-primary": "#12345",
        },
      }),
    });

    const corruptResult = applyCachedThemeBeforeMount({
      storage: corruptCoreValueStorage,
      root: document.documentElement,
    });
    expect(corruptResult).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ink-primary")).toBe("");
    expect(document.documentElement.dataset.theme).toBe("nightrunner");
  });

  it("loads the lazy Obsidian palette stylesheet once", async () => {
    const pending = loadObsidianStylesheet();
    expect(loadObsidianStylesheet()).toBe(pending);
    await expect(pending).resolves.toBeUndefined();
  });

  it("applies data-theme and the persisted data-hud intensity before mount", () => {
    const root = document.documentElement;
    expect(applyCachedThemeBeforeMount({ storage: makeMemoryStorage(), root })).toBeNull();
    expect(root.dataset.theme).toBe("nightrunner");
    expect(root.dataset.hud).toBe("tactical");

    const obsidianStorage = makeMemoryStorage({
      [PERSISTENCE_KEYS.themeCache]: JSON.stringify({ active: "obsidian" }),
      [PERSISTENCE_KEYS.prefs]: JSON.stringify({
        showRawDelegationTools: false,
        hudIntensity: "overdrive",
      }),
    });
    expect(applyCachedThemeBeforeMount({ storage: obsidianStorage, root })).toBeNull();
    expect(root.dataset.theme).toBe("obsidian");
    expect(root.dataset.hud).toBe("overdrive");

    const caelestiaStorage = makeMemoryStorage({
      [PERSISTENCE_KEYS.themeCache]: JSON.stringify({
        active: "caelestia",
        tokens: CORE_CAELESTIA_TOKENS,
      }),
      [PERSISTENCE_KEYS.prefs]: JSON.stringify({ hudIntensity: "warp-9" }),
    });
    expect(applyCachedThemeBeforeMount({ storage: caelestiaStorage, root })?.active).toBe(
      "caelestia",
    );
    expect(root.dataset.theme).toBe("caelestia");
    expect(root.dataset.hud).toBe("tactical");
  });

  it("applies live Caelestia tokens, removes stale keys on scheme updates, and clears DOM tokens on Obsidian and Nightrunner", () => {
    const storage = makeMemoryStorage();
    const schemeA: WireServerTheme = {
      active: "caelestia",
      schemeName: "Nightfall",
      mode: "dark",
      updatedAt: "2026-11-29T10:00:00.000Z",
      tokens: {
        ...CORE_CAELESTIA_TOKENS,
        "--surface-canvas": "#101116",
        "--accent-brand": "#c8b6ff",
        "--only-in-a": "#223344",
      },
      htmlRenderTheme: {
        "--background": "#101116",
        "--accent": "#c8b6ff",
      },
    };

    syncServerTheme(schemeA, { storage, root: document.documentElement });
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#101116");
    expect(document.documentElement.style.getPropertyValue("--only-in-a")).toBe("#223344");
    expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toContain("Nightfall");

    const schemeB: WireServerTheme = {
      active: "caelestia",
      schemeName: "Dusk",
      mode: "dark",
      updatedAt: "2026-11-29T10:01:00.000Z",
      tokens: {
        ...CORE_CAELESTIA_TOKENS,
        "--surface-canvas": "#121014",
        "--accent-brand": "#f2b8b5",
      },
      htmlRenderTheme: {
        "--background": "#121014",
        "--accent": "#f2b8b5",
      },
    };
    syncServerTheme(schemeB, { storage, root: document.documentElement });
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("#121014");
    expect(document.documentElement.style.getPropertyValue("--only-in-a")).toBe("");

    expect(document.documentElement.dataset.theme).toBe("caelestia");

    syncServerTheme({ active: "obsidian" }, { storage });
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--accent-brand")).toBe("");
    expect(document.documentElement.dataset.theme).toBe("obsidian");
    expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toBe('{"active":"obsidian"}');

    syncServerTheme(schemeB, { storage, root: document.documentElement });
    syncServerTheme(
      { active: "nightrunner", fallbackReason: "insufficient_contrast" },
      { storage },
    );
    expect(document.documentElement.style.getPropertyValue("--surface-canvas")).toBe("");
    expect(document.documentElement.dataset.theme).toBe("nightrunner");
    expect(storage.getItem(PERSISTENCE_KEYS.themeCache)).toBeNull();

    expect(
      mergeHtmlRenderThemeVariables(COCKPIT_HTML_RENDER_THEME.variables, schemeB),
    ).toMatchObject({
      "--background": "#121014",
      "--accent": "#f2b8b5",
      "--radius": COCKPIT_HTML_RENDER_THEME.variables["--radius"],
    });
    expect(
      mergeHtmlRenderThemeVariables(COCKPIT_HTML_RENDER_THEME.variables, { active: "obsidian" }),
    ).toBe(COCKPIT_HTML_RENDER_THEME.variables);
  });

  it("re-posts ui/notifications/host-context-changed to mounted HtmlRenderFrame when serverTheme switches without reloading", async () => {
    const mintAssetUrl = vi.fn(async () => ({
      relativeUrl: "/api/assets/test-token",
      expiresAt: Date.parse("2026-11-29T12:00:00.000Z"),
    }));
    useCockpitStore.setState({ mintAssetUrl });

    await act(async () => {
      root.render(
        createElement(HtmlRenderFrame, {
          meta: {
            attachmentId: "att-theme-1",
            title: "Live Board",
            height: 240,
          },
          producingThreadId: "thread-1",
          onOpenImage: vi.fn(),
        }),
      );
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });

    const iframe = container.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    const initialSrc = iframe!.getAttribute("src");
    const postMessage = vi.fn();
    Object.defineProperty(iframe!, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });

    act(() => {
      iframe!.dispatchEvent(new Event("load"));
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "ui/notifications/host-context-changed",
        params: expect.objectContaining({
          theme: "dark",
          styles: {
            variables: expect.objectContaining({
              "--background": COCKPIT_HTML_RENDER_THEME.variables["--background"],
            }),
          },
        }),
      }),
      "*",
    );

    postMessage.mockClear();

    const caelestiaTheme: WireServerTheme = {
      active: "caelestia",
      schemeName: "Caelestia Live",
      mode: "dark",
      updatedAt: "2026-11-29T10:05:00.000Z",
      tokens: { "--surface-canvas": "#141218" },
      htmlRenderTheme: {
        "--background": "#141218",
        "--accent": "#d0bcff",
      },
    };
    act(() => {
      useCockpitStore.setState({ serverTheme: caelestiaTheme });
    });

    expect(iframe!.getAttribute("src")).toBe(initialSrc);
    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "dark",
          styles: {
            variables: expect.objectContaining({
              "--background": "#141218",
              "--accent": "#d0bcff",
            }),
          },
        },
      }),
      "*",
    );

    postMessage.mockClear();
    act(() => {
      useCockpitStore.setState({ serverTheme: { active: "obsidian" } });
    });

    expect(iframe!.getAttribute("src")).toBe(initialSrc);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "dark",
          styles: {
            variables: expect.objectContaining({
              "--background": COCKPIT_HTML_RENDER_THEME.variables["--background"],
              "--accent": COCKPIT_HTML_RENDER_THEME.variables["--accent"],
            }),
          },
        },
      }),
      "*",
    );
  });
});

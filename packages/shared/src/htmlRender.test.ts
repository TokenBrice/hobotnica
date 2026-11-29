import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  BOARD_READY_METHOD,
  BOARD_SELECTION_CHANGED_METHOD,
  BOARD_SET_SELECTION_METHOD,
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  filePreviewRestoreScrollMessage,
  htmlRenderFileName,
  htmlRenderShortcutsMessage,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  injectHtmlRenderBootstrap,
  isFilePreviewScrollRestored,
  readFilePreviewScroll,
  readHtmlRenderImageRequest,
  readHtmlRenderKeyDown,
  readHtmlRenderLinkRequest,
} from "./htmlRender.ts";
import { MCP_APP_DOCUMENT_MESSAGE } from "./mcpApp.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

function makeChoice(id: string, textContent = "", attributes: Record<string, string> = {}) {
  return {
    dataset: { hbtChoice: id, hbtLabel: attributes["data-hbt-label"], hbtState: undefined },
    textContent,
    attributes,
    hasAttribute: (key: string) => Object.hasOwn(attributes, key),
    getAttribute: (key: string) => attributes[key] ?? null,
    setAttribute: (key: string, value: unknown) => {
      attributes[key] = String(value);
    },
    matches: (selector: string) => selector.includes("[data-hbt-choice]"),
  };
}

function runBoard(choices: ReturnType<typeof makeChoice>[] = []) {
  type Listener = (event: unknown) => void;
  const listeners = new Map<string, Listener>();
  const on = (type: string, listener: Listener) => listeners.set(type, listener);
  const postMessage =
    vi.fn<(message: { method: string; params: unknown }, origin: string) => void>();
  const parent = { postMessage };
  const dispatchEvent = vi.fn();
  const window: {
    parent: typeof parent;
    addEventListener: typeof on;
    dispatchEvent: typeof dispatchEvent;
    hobotnicaBoard?: { setSelection: (payload: unknown) => void; getSelection: () => unknown };
  } = { parent, addEventListener: on, dispatchEvent };
  const frames: (() => void)[] = [];
  const html = injectHtmlRenderBootstrap("<p>Board</p>");
  let mutated = () => {};
  NodeVM.runInNewContext(html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>")), {
    document: { addEventListener: on, getElementById: () => ({}), querySelectorAll: () => choices },
    location: { hash: "" },
    window,
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    CustomEvent: function (type: string, init: { detail: unknown }) {
      return { type, detail: init.detail };
    },
    MutationObserver: class {
      constructor(callback: () => void) {
        mutated = callback;
      }
      observe() {}
    },
  });
  return {
    postMessage,
    frames,
    dispatchEvent,
    board: window.hobotnicaBoard!,
    mutated,
    emit: (type: string, event: unknown) => listeners.get(type)?.(event),
    replay: (items: unknown, source: object = parent) =>
      listeners.get("message")?.({
        source,
        data: { jsonrpc: "2.0", method: BOARD_SET_SELECTION_METHOD, params: { items } },
      }),
  };
}

describe("htmlRenderFileName", () => {
  it("never ends on half of an emoji at the length limit", () => {
    const fits = "a".repeat(118);
    const crosses = "a".repeat(119);
    expect(htmlRenderFileName(`${fits}🚀 report`)).toBe(`${fits}🚀.html`);
    expect(htmlRenderFileName(`${crosses}🚀 report`)).toBe(`${crosses}.html`);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="hobotnica-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
    expect(injected.match(/window\.addEventListener\("message"/g)).toHaveLength(1);
    expect(injected).toContain("e.source===window.parent");
    const css = /<style id="hobotnica-theme">([^<]+)<\/style>/.exec(injected)?.[1];
    expect(css).not.toMatch(/@keyframes|infinite|backdrop-filter/i);
    expect(css?.match(/[^{}]+\{[^{}]*user-select:none[^{}]*\}/g)).toEqual([
      "[data-hbt-choice]{user-select:none;cursor:pointer}",
    ]);
    expect(css).toContain(":where(:focus-visible){outline:2px solid var(--ring)}");
    expect(css).toContain(
      '[data-hbt-choice][data-hbt-state="pick"]{box-shadow:inset 0 0 0 2px var(--success)}',
    );
    expect(css).toContain(
      '[data-hbt-choice][data-hbt-state="reject"]{box-shadow:inset 0 0 0 2px var(--destructive);opacity:0.55}',
    );
    expect(css).toContain(
      ":where(img:not(a[href] img,button img,[data-hbt-choice] img)){cursor:zoom-in}",
    );
    for (const image of ["t", "m"])
      expect(injected).toContain(image + '.closest("a[href],button,[data-hbt-choice]")');
  });

  it.each([
    { styleId: "hobotnica-theme", fragment: "hobotnica", shortcuts: "hobotnica" },
    { styleId: "t3-theme", fragment: "t3", shortcuts: "t3" },
    { styleId: "hobotnica-theme", fragment: "hobotnica", shortcuts: "t3" },
  ])("applies the $fragment theme and accepts $shortcuts shortcut settings", (input) => {
    const theme = { appearance: "light" as const, variables: { "--background": "#fff" } };
    const canonicalHash = htmlRenderThemeFragment(theme) + HTML_RENDER_CONTAIN_SCROLL_FRAGMENT;
    expect(canonicalHash).toMatch(/^#hobotnica-theme=.+&hobotnica-contain-scroll$/);
    const hash =
      input.fragment === "t3" ? canonicalHash.replaceAll("hobotnica-", "t3-") : canonicalHash;
    const html = injectHtmlRenderBootstrap("<p>Report</p>");
    const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
    const parent = { postMessage: vi.fn() };
    const style = { textContent: "" };
    const history = { replaceState: vi.fn() };
    const scrollIntoView = vi.fn();
    const Element = { prototype: { scrollIntoView } };
    const addEventListener = vi.fn<(type: string, listener: (event: unknown) => void) => void>();
    NodeVM.runInNewContext(script, {
      document: {
        getElementById: (id: string) => (id === input.styleId ? style : null),
        addEventListener: vi.fn(),
        querySelectorAll: () => [],
      },
      window: { parent, addEventListener, removeEventListener: vi.fn() },
      location: { hash, pathname: "/chart.html", search: "" },
      history,
      Element,
      MutationObserver: class {
        observe() {}
      },
      setTimeout: vi.fn(),
    });
    expect(style.textContent).toContain(":root{color-scheme:light;--background:#fff;}");
    expect(history.replaceState).toHaveBeenCalledWith(undefined, "", "/chart.html");
    expect(Element.prototype.scrollIntoView).not.toBe(scrollIntoView);

    const shortcut = { key: "k", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    const message = htmlRenderShortcutsMessage([shortcut], []);
    expect(message.method).toBe("hobotnica/notifications/shortcuts");
    const receive = (data: unknown, source = parent) => {
      for (const [type, listener] of addEventListener.mock.calls) {
        if (type === "message") listener({ data, source });
      }
    };
    const fonts = '"Hobotnica Sans", system-ui, sans-serif';
    const themeChanged = htmlRenderThemeMessage({
      appearance: "dark",
      variables: {
        "--font-sans": fonts,
        "--font-mono": "'SF Mono', monospace",
        "--background": "#a0b1c2",
        "--foreground": "rgb(1, 2, 3)",
        "--accent": "rgba(1, 2, 3, 0.5)",
        "--info": "hsl(240deg 30% 50%)",
        "--radius": "0.5rem",
        "--border-width": "1px",
        "--url": "url(https://invalid.test/a)",
        "--escaped-url": String.raw`u\72l(https://invalid.test/a)`,
        "--comment-url": "u/**/rl(https://invalid.test/a)",
        "--spaced-url": "URL \t(https://invalid.test/a)",
        "--image-set-url": 'image-set("https://invalid.test/a")',
      },
    });
    const initialStyle = style.textContent;
    receive(themeChanged, { postMessage: vi.fn() });
    expect(style.textContent).toBe(initialStyle);
    receive(themeChanged);
    for (const [name, value] of Object.entries(themeChanged.params.styles.variables)) {
      if (name.endsWith("url")) expect(style.textContent).not.toContain(name + ":");
      else expect(style.textContent).toContain(name + ":" + value + ";");
    }
    const event = {
      ...shortcut,
      isTrusted: true,
      code: "KeyK",
      composedPath: () => [],
      getModifierState: () => false,
      preventDefault: vi.fn(),
    };
    const press = () => {
      for (const [type, listener] of addEventListener.mock.calls) {
        if (type === "keydown") listener(event);
      }
    };
    const shortcutSettings = { ...message, method: `${input.shortcuts}/notifications/shortcuts` };
    receive(shortcutSettings, { postMessage: vi.fn() });
    press();
    expect(parent.postMessage).not.toHaveBeenCalled();
    receive(shortcutSettings);
    press();
    expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        method: `${input.fragment}/notifications/keydown`,
      }),
      "*",
    );
    expect(readHtmlRenderKeyDown(parent.postMessage.mock.calls[0]?.[0])).toMatchObject(shortcut);
  });

  it.each([
    "<html><head data-condition='x > 0'>",
    '<html><head data-condition="x > 0" data-label=\'it "works"\'>',
    "<html data-condition='x > 0'>",
    '<html data-condition="x > 0" data-label="it \'works\'">',
  ])("keeps the bootstrap after the complete opening tag: %s", (opening) => {
    const prefix = `<!doctype html>${opening}`;
    const head = opening.startsWith("<html><head") ? "" : "<head>";
    const content = `${head ? "" : "<title>Report</title></head>"}<body><p>Report</p></body></html>`;
    const injected = injectHtmlRenderBootstrap(prefix + content);
    expect(injected.startsWith(`${prefix}${head}<meta charset="utf-8">`)).toBe(true);
    expect(injected.indexOf('<style id="hobotnica-theme">')).toBeGreaterThan(prefix.length);
    expect(injected).toContain("<script>");
    expect(injected.endsWith(content)).toBe(true);
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["textarea", "iframe", "plaintext"])("keeps the bootstrap outside %s content", (tag) => {
    const fragment = `<${tag}><head><meta name="viewport"></head></${tag}>`;
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="hobotnica-theme">')).toBeLessThan(
      injected.indexOf(`<${tag}>`),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    '<template><head><meta name="viewport"></head></template>',
    '<template><template>inner</template><head><meta name="viewport"></head></template>',
    '<template data-if="a<b"><head><meta name="viewport"></head></template>',
  ])("keeps the bootstrap outside inert template content: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="hobotnica-theme">')).toBeLessThan(
      injected.indexOf("<template"),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<template ",
    "<template '",
    "<meta ",
    "<meta name ",
    '<meta "',
    "<head ",
    "<head '",
    '<html a="b" ',
  ])("scans a run of unclosed %s tags in one pass", (tag) => {
    const fragment = tag.repeat(2_000_000 / tag.length);
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it("ignores tags written inside comments and scripts", () => {
    const html =
      '<!-- copy <head> and <meta name="viewport"> here --><html><head>' +
      "<script>const tag = '<meta name=\"viewport\">';</script></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    expect(injected.indexOf('<style id="hobotnica-theme">')).toBeGreaterThan(
      injected.indexOf("<html><head>"),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
  });
});

describe("HTML render boards", () => {
  it("uses only the canonical JSON-RPC methods and activates lazily for custom boards", () => {
    expect(BOARD_READY_METHOD).toBe("hobotnica/notifications/board-ready");
    expect(BOARD_SELECTION_CHANGED_METHOD).toBe("hobotnica/notifications/board-selection-changed");
    expect(BOARD_SET_SELECTION_METHOD).toBe("hobotnica/notifications/board-set-selection");
    const { board, emit, frames, mutated, postMessage } = runBoard();
    mutated();
    emit("DOMContentLoaded", {});
    expect(postMessage).not.toHaveBeenCalled();

    board.setSelection({ items: [] });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      { jsonrpc: "2.0", method: BOARD_READY_METHOD, params: {} },
      "*",
    );
    const items = Array.from({ length: 70 }, (_, index) => ({
      id: String(index),
      label: "Variant",
      state: "note",
      note: "Adjust contrast",
    }));
    board.setSelection({ items });
    expect(frames).toHaveLength(1);
    frames.shift()?.();
    const selection = { items: items.slice(0, 64) };
    expect(board.getSelection()).toEqual(selection);
    expect(postMessage).toHaveBeenLastCalledWith(
      { jsonrpc: "2.0", method: BOARD_SELECTION_CHANGED_METHOD, params: selection },
      "*",
    );
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it("cycles declarative choices, preserves author attributes, and replays parent state", () => {
    const variant = makeChoice("variant", "  Original  ", {
      "data-hbt-label": "Alt",
      tabindex: "2",
    });
    const choices: (typeof variant)[] = [];
    const { board, dispatchEvent, emit, frames, mutated, postMessage, replay } = runBoard(choices);
    choices.push(variant);
    mutated();
    emit("DOMContentLoaded", {});
    expect(postMessage.mock.calls.map(([message]) => message.method)).toEqual([BOARD_READY_METHOD]);
    expect(variant.attributes).toMatchObject({
      role: "button",
      tabindex: "2",
      "aria-pressed": "false",
    });

    const gesture = (type: string, overrides: Record<string, unknown> = {}) =>
      emit(type, {
        type,
        composedPath: () => [variant],
        button: 0,
        preventDefault: vi.fn(),
        ...overrides,
      });
    for (const control of ["input", "summary", "[contenteditable]"]) {
      const nested = { matches: (selector: string) => selector.split(",").includes(control) };
      const composedPath = () => [nested, variant];
      const preventDefault = vi.fn();
      gesture("click", { composedPath, preventDefault });
      gesture("keydown", { key: " ", composedPath, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(variant.dataset.hbtState).toBeUndefined();
    }
    expect(frames).toHaveLength(0);

    gesture("click");
    expect(variant.dataset.hbtState).toBe("pick");
    expect(variant.attributes["aria-pressed"]).toBe("true");
    expect(board.getSelection()).toEqual({
      items: [{ id: "variant", label: "Alt", state: "pick" }],
    });
    gesture("keydown", { key: "Enter" });
    expect(variant.dataset.hbtState).toBe("reject");
    expect(variant.attributes["aria-pressed"]).toBe("mixed");
    gesture("keydown", { key: " " });
    expect(variant.dataset.hbtState).toBeUndefined();
    gesture("click", { shiftKey: true });
    expect(variant.dataset.hbtState).toBe("reject");
    gesture("click", { shiftKey: true });
    expect(variant.dataset.hbtState).toBeUndefined();
    frames.shift()?.();

    const items = [
      { id: "variant", state: "pick" },
      { id: "later", state: "reject" },
    ];
    replay(items, {});
    expect(dispatchEvent).not.toHaveBeenCalled();
    expect(variant.dataset.hbtState).toBeUndefined();
    replay(items);
    expect(dispatchEvent).toHaveBeenCalledExactlyOnceWith({
      type: "hobotnica:board-sync",
      detail: { items },
    });
    expect(variant.dataset.hbtState).toBe("pick");
    const later = makeChoice("later", "  Later choice  ");
    choices.push(later);
    mutated();
    expect(later.dataset.hbtState).toBe("reject");
    expect(frames).toHaveLength(0);
    expect(board.getSelection()).toEqual({
      items: [
        { id: "variant", state: "pick", label: "Alt" },
        { id: "later", state: "reject", label: "Later choice" },
      ],
    });
    replay([]);
    expect(variant.dataset.hbtState).toBeUndefined();
    expect(variant.attributes["aria-pressed"]).toBe("false");
  });
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it.each(["hobotnica", "t3"])("accepts image URLs in a %s open-image notification", (prefix) => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: `${prefix}/notifications/open-image`,
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("keeps the page's other images, dropping unsafe ones, around the clicked image", () => {
    const b = { src: "https://example.com/b.png", name: "B" };
    const params = {
      ...b,
      images: [{ src: "https://example.com/a.png", name: "A" }, { src: "blob:null/1" }, b, null],
      index: 2,
    };
    const request = (overrides: object) =>
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/open-image",
        params: { ...params, ...overrides },
      });
    expect(request({})).toEqual({
      images: [{ src: "https://example.com/a.png", name: "A" }, b],
      index: 1,
    });
    // An index that does not point at the clicked image falls back to that image alone.
    expect(request({ index: 0 })).toEqual({ images: [b], index: 0 });
    expect(request({ index: -1 })).toEqual({ images: [b], index: 0 });
  });
});

describe("file preview scroll bridge", () => {
  it.each(["hobotnica", "t3"])("reads %s scroll and restore messages", (prefix) => {
    const parent = { postMessage: vi.fn() };
    const addEventListener = vi.fn<(type: string, listener: (event: unknown) => void) => void>();
    const scrollTo = vi.fn();
    let pendingFrame: (() => void) | null = null;
    NodeVM.runInNewContext(FILE_PREVIEW_SCROLL_SCRIPT.slice(8, -9), {
      window: { parent },
      addEventListener,
      scrollTo,
      scrollX: 4,
      scrollY: 12,
      requestAnimationFrame: (callback: () => void) => {
        pendingFrame = callback;
        return 1;
      },
    });
    const triggerScroll = () => {
      addEventListener.mock.calls.find(([event]) => event === "scroll")?.[1]({});
      pendingFrame?.();
      pendingFrame = null;
    };

    // Before any restore message, scroll reports using the legacy method both hosts accept.
    triggerScroll();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "t3/notifications/file-preview-scroll",
        params: { x: 4, y: 12 },
      }),
      "*",
    );

    const scroll = { x: 10, y: 20 };
    const restore = filePreviewRestoreScrollMessage(scroll);
    expect(restore.method).toBe("hobotnica/file-preview/restore-scroll");
    addEventListener.mock.calls.find(([event]) => event === "message")?.[1]({
      source: parent,
      data: { ...restore, method: `${prefix}/file-preview/restore-scroll` },
    });
    expect(scrollTo).toHaveBeenCalledWith({ left: 10, top: 20, behavior: "instant" });
    expect(isFilePreviewScrollRestored(parent.postMessage.mock.calls[1]?.[0])).toBe(true);

    // After restore, subsequent scroll notifications match the host's protocol prefix.
    triggerScroll();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: `${prefix}/notifications/file-preview-scroll`,
        params: { x: 4, y: 12 },
      }),
      "*",
    );
    expect(
      readFilePreviewScroll({
        jsonrpc: "2.0",
        method: `${prefix}/notifications/file-preview-scroll`,
        params: scroll,
      }),
    ).toEqual(scroll);
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__hobotnica__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["hobotnica.html_render", { structuredContent: result, content: [] }],
      ["hobotnica-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "hobotnica.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

describe("cockpit htmlRenderBridge method parity", () => {
  it("pins board and document-port protocol strings against apps/cockpit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = path.resolve(
        path.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "../../..",
      );
      const bridgeSource = yield* fs.readFileString(
        path.join(repoRoot, "apps/cockpit/src/state/htmlRenderBridge.ts"),
      );
      const frameSource = yield* fs.readFileString(
        path.join(repoRoot, "apps/cockpit/src/components/HtmlRenderFrame.tsx"),
      );
      for (const method of [
        BOARD_READY_METHOD,
        BOARD_SELECTION_CHANGED_METHOD,
        BOARD_SET_SELECTION_METHOD,
      ]) {
        expect(bridgeSource).toContain(`= ${JSON.stringify(method)}`);
      }
      expect(frameSource + bridgeSource).toContain(`= ${JSON.stringify(MCP_APP_DOCUMENT_MESSAGE)}`);
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));
});

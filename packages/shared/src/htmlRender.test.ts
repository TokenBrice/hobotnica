import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  filePreviewRestoreScrollMessage,
  htmlRenderFileName,
  htmlRenderShortcutsMessage,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
  isFilePreviewScrollRestored,
  readFilePreviewScroll,
  readHtmlRenderImageRequest,
  readHtmlRenderKeyDown,
  readHtmlRenderLinkRequest,
} from "./htmlRender.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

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
      },
      window: { parent, addEventListener, removeEventListener: vi.fn() },
      location: { hash, pathname: "/chart.html", search: "" },
      history,
      Element,
      setTimeout: vi.fn(),
    });
    expect(style.textContent).toContain(":root{color-scheme:light;--background:#fff;}");
    expect(history.replaceState).toHaveBeenCalledWith(undefined, "", "/chart.html");
    expect(Element.prototype.scrollIntoView).not.toBe(scrollIntoView);

    const shortcut = { key: "k", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    const message = htmlRenderShortcutsMessage([shortcut], []);
    expect(message.method).toBe("hobotnica/notifications/shortcuts");
    for (const [type, listener] of addEventListener.mock.calls) {
      if (type === "message")
        listener({
          source: parent,
          data: { ...message, method: `${input.shortcuts}/notifications/shortcuts` },
        });
    }
    const event = {
      ...shortcut,
      isTrusted: true,
      code: "KeyK",
      composedPath: () => [],
      getModifierState: () => false,
      preventDefault: vi.fn(),
    };
    for (const [type, listener] of addEventListener.mock.calls) {
      if (type === "keydown") listener(event);
    }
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

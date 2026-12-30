import { describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { escapeHtmlText, type LocalMarkdownMedia } from "./sanitizeBridge.ts";
import {
  isSafeCockpitHref,
  isSafeCockpitImageSrc,
  sanitizeMarkdownHtml,
  sanitizeMarkdownMediaHtml,
} from "./sanitizeHtml.ts";

describe("sanitizeHtml", () => {
  it("keeps drive paths as media metadata and suppresses local media inside quotes", () => {
    const entries = new WeakMap<Element, LocalMarkdownMedia>();
    const sanitized = sanitizeMarkdownMediaHtml(
      '<q><strong><img src="/work/quoted.png" alt="Quoted"></strong></q>' +
        '<blockquote><img src="C:/work/cited.png" alt="Cited"></blockquote>' +
        '<img src="C:/work/chart.png" alt="Chart">' +
        '<img src="C:%5Cwork%5Cwin.png" alt="Win">',
      entries,
    );
    expect(sanitized).toBeInstanceOf(DocumentFragment);
    if (typeof sanitized === "string") throw new Error("Expected a document fragment");
    expect(sanitized.querySelector("strong span")?.textContent).toBe("Quoted");
    expect(sanitized.querySelector("blockquote span")?.textContent).toBe("Cited");
    const images = [...sanitized.querySelectorAll("img")];
    expect(images).toHaveLength(2);
    expect(images[0]?.hasAttribute("src")).toBe(false);
    expect(entries.get(images[0]!)).toEqual({
      path: "C:/work/chart.png",
      mediaKind: "image",
      alt: "Chart",
    });
    expect(entries.get(images[1]!)).toEqual({
      path: "C:\\work\\win.png",
      mediaKind: "image",
      alt: "Win",
    });
  });

  it("excludes video and audio inside links and keeps them outside the 32-image mint cap", () => {
    const entries = new WeakMap<Element, LocalMarkdownMedia>();
    const clips = Array.from(
      { length: 4 },
      (_, i) => `<img src="/work/clip-${i}.mp4" alt="Clip ${i}">`,
    ).join("");
    const pics = Array.from(
      { length: 32 },
      (_, i) => `<img src="/work/pic-${i}.png" alt="Pic ${i}">`,
    ).join("");
    const sanitized = sanitizeMarkdownMediaHtml(
      `${clips}${pics}<a href="https://example.com"><img src="/work/linked.mp4" alt="Linked"></a>`,
      entries,
    );
    if (typeof sanitized === "string") throw new Error("Expected a document fragment");
    expect(sanitized.querySelector("a span")?.textContent).toBe("Linked");
    const imgs = [...sanitized.querySelectorAll("img")];
    expect(imgs).toHaveLength(36);
    expect(imgs.filter((img) => entries.get(img)?.mediaKind === "image")).toHaveLength(32);
    expect(imgs.filter((img) => entries.get(img)?.mediaKind === "video")).toHaveLength(4);
  });
  it("strips scripts, event handlers, iframes, and dangerous href schemes", () => {
    const dirty = [
      "<p>Hello <strong>world</strong></p>",
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)">',
      '<a href="javascript:alert(1)">bad js</a>',
      '<a href="JaVa\tScRiPt:alert(1)">obfuscated js</a>',
      '<a href="data:text/html,<script>alert(1)</script>">bad data</a>',
      '<a href="//evil.example/phish">protocol relative</a>',
      '<iframe src="https://evil.example"></iframe>',
    ].join("");

    const clean = sanitizeMarkdownHtml(dirty);

    expect(clean).toContain("<p>Hello <strong>world</strong></p>");
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("alert(");
    expect(clean).not.toContain("onerror");
    expect(clean).not.toContain("javascript:");
    expect(clean).not.toContain("data:text/html");
    expect(clean).not.toContain("//evil.example");
    expect(clean).not.toContain("<iframe");
  });

  it("allows hobotnica-thread:// links in-app and hardens external https links", () => {
    const input = [
      '<a href="hobotnica-thread://thread-main-1">Jump to thread</a>',
      '<a href="https://example.com/docs" target="_self">External docs</a>',
      '<a href="mailto:dev@example.com">Mail</a>',
      '<a href="/threads/thread-main-1">Relative</a>',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);

    expect(clean).toContain('href="hobotnica-thread://thread-main-1"');
    expect(clean).not.toMatch(/hobotnica-thread:\/\/thread-main-1"[^>]*target="_blank"/);
    expect(clean).toContain('href="https://example.com/docs"');
    expect(clean).toContain('target="_blank"');
    expect(clean).toContain('rel="noopener noreferrer"');
    expect(clean).toContain('href="mailto:dev@example.com"');
    expect(clean).toContain('href="/threads/thread-main-1"');
  });

  it("preserves safe syntax-highlighting styles while stripping unsafe CSS expressions", () => {
    const input =
      '<pre class="highlights"><span style="color:#34d399; font-weight:600; background-image:url(https://evil.example/track)">const</span></pre>';

    const clean = sanitizeMarkdownHtml(input);

    expect(clean).toContain('class="highlights"');
    expect(clean).toContain("color:#34d399");
    expect(clean).toContain("font-weight:600");
    expect(clean).not.toContain("background-image");
    expect(clean).not.toContain("evil.example");
  });

  it("restricts class attributes to safe highlighter tokens and drops id attributes", () => {
    const input = [
      '<div class="fixed inset-0 z-50 bg-red-500" id="evil">hi</div>',
      '<pre class="shiki-dark fixed"><code class="language-ts hljs-keyword z-50" id="code-1">const x = 1;</code></pre>',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);

    expect(clean).not.toContain("fixed");
    expect(clean).not.toContain("inset-0");
    expect(clean).not.toContain("z-50");
    expect(clean).not.toContain('id="evil"');
    expect(clean).not.toContain('id="code-1"');
    expect(clean).toContain("<div>hi</div>");
    expect(clean).toContain('class="shiki-dark"');
    expect(clean).toContain('class="language-ts hljs-keyword"');
  });

  it("blocks external http(s) image auto-loads while allowing minted /api/assets/ and raster base64 data images", () => {
    const input = [
      '<img src="https://evil.example/pixel.png" alt="tracker">',
      '<img src="http://127.0.0.1:8080/internal.png">',
      '<img src="/api/assets/tok-123/screenshot.png" alt="local">',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);

    expect(clean).not.toContain("evil.example");
    expect(clean).not.toContain("127.0.0.1");
    expect(clean).not.toMatch(/<img[^>]+src="https?:/i);
    expect(clean).toContain("<span>tracker</span>");
    expect(clean).toContain('src="/api/assets/tok-123/screenshot.png"');
    expect(clean).toContain('src="data:image/png;base64,iVBORw0KGgo="');
  });

  it("validates href and image src allowlists directly", () => {
    expect(isSafeCockpitHref("hobotnica-thread://thread-42")).toBe(true);
    expect(isSafeCockpitHref("https://github.com/TokenBrice/hobotnica")).toBe(true);
    expect(isSafeCockpitHref("/api/assets/tok/img.png")).toBe(true);
    expect(isSafeCockpitHref("file:///workspace/hobotnica/src/App.tsx#L10")).toBe(true);
    expect(isSafeCockpitHref("file://evil-host/share/secret.txt")).toBe(false);
    expect(isSafeCockpitHref("javascript:void(0)")).toBe(false);
    expect(isSafeCockpitHref("hobotnica-thread://")).toBe(false);
    expect(isSafeCockpitHref("//evil.example")).toBe(false);
    expect(isSafeCockpitHref("/\\evil.example")).toBe(false);
    expect(isSafeCockpitHref("\\/evil.example")).toBe(false);
    expect(isSafeCockpitHref("\\\\evil.example")).toBe(false);

    const backslashLinks = sanitizeMarkdownHtml(
      '<a href="/\\evil.example/a">slash-back</a><a href="\\/evil.example/b">back-slash</a>',
    );
    expect(backslashLinks).not.toContain("evil.example");
    expect(backslashLinks).not.toContain("href=");

    expect(isSafeCockpitImageSrc("/api/assets/tok/preview.png")).toBe(true);
    expect(isSafeCockpitImageSrc("/api/assets/../secrets/key")).toBe(false);
    expect(isSafeCockpitImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSafeCockpitImageSrc("https://avatars.githubusercontent.com/u/1")).toBe(false);
    expect(isSafeCockpitImageSrc("http://127.0.0.1/pixel.png")).toBe(false);
    expect(isSafeCockpitImageSrc("hobotnica-thread://thread-42")).toBe(false);
    expect(isSafeCockpitImageSrc("data:image/svg+xml,<svg/>")).toBe(false);
    expect(escapeHtmlText("<img src=\"x\" onerror='1'>&")).toBe(
      "&lt;img src=&quot;x&quot; onerror=&#39;1&#39;&gt;&amp;",
    );
  });

  it("preserves safe disabled GFM task-list checkboxes inside <li> while stripping unsafe inputs", () => {
    const input = [
      "<ul>",
      '<li><input type="checkbox" checked disabled> Done task</li>',
      '<li><input type="checkbox" onclick="alert(1)" name="evil" class="fixed" style="color:red" aria-label="spoof"> Open task</li>',
      '<li><p><input type="checkbox" checked disabled> Loose task</p></li>',
      '<li><input type="text" value="secret"> Text input inside li</li>',
      '<li><input type="password" value="pw"> Password inside li</li>',
      "<li><input> Typeless input</li>",
      "</ul>",
      '<div><input type="checkbox" checked disabled> Outside li</div>',
      '<p><input type="checkbox"> Inside paragraph</p>',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);
    const doc = new DOMParser().parseFromString(clean, "text/html");
    const inputs = Array.from(doc.querySelectorAll("input"));

    expect(inputs).toHaveLength(3);
    const [doneBox, openBox, looseBox] = inputs;
    expect(doneBox?.parentElement?.tagName.toLowerCase()).toBe("li");
    expect(doneBox?.getAttribute("type")).toBe("checkbox");
    expect(doneBox?.hasAttribute("checked")).toBe(true);
    expect(doneBox?.hasAttribute("disabled")).toBe(true);
    expect(doneBox?.getAttribute("tabindex")).toBe("-1");
    expect(doneBox?.getAttribute("aria-label")).toBe("Completed task");

    expect(openBox?.parentElement?.tagName.toLowerCase()).toBe("li");
    expect(openBox?.getAttribute("type")).toBe("checkbox");
    expect(openBox?.hasAttribute("checked")).toBe(false);
    expect(openBox?.hasAttribute("disabled")).toBe(true);
    expect(openBox?.getAttribute("tabindex")).toBe("-1");
    expect(openBox?.getAttribute("aria-label")).toBe("Incomplete task");

    expect(looseBox?.parentElement?.tagName.toLowerCase()).toBe("p");
    expect(looseBox?.parentElement?.parentElement?.tagName.toLowerCase()).toBe("li");
    expect(looseBox?.hasAttribute("checked")).toBe(true);
    expect(looseBox?.hasAttribute("disabled")).toBe(true);
    expect(openBox?.hasAttribute("onclick")).toBe(false);
    expect(openBox?.hasAttribute("name")).toBe(false);
    expect(openBox?.hasAttribute("class")).toBe(false);
    expect(openBox?.hasAttribute("style")).toBe(false);

    expect(clean).not.toContain('type="text"');
    expect(clean).not.toContain('type="password"');
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("spoof");

    // Re-sanitizing an already sanitized task list remains idempotent.
    const resanitized = sanitizeMarkdownHtml(clean);
    const resanitizedDoc = new DOMParser().parseFromString(resanitized, "text/html");
    const resanitizedInputs = Array.from(resanitizedDoc.querySelectorAll("input"));
    expect(resanitizedInputs).toHaveLength(3);
    expect(resanitizedInputs[0]?.getAttribute("tabindex")).toBe("-1");
    expect(resanitizedInputs[0]?.getAttribute("aria-label")).toBe("Completed task");
    expect(resanitizedInputs[1]?.getAttribute("aria-label")).toBe("Incomplete task");
  });

  it("isolates DOMPurify hooks per module evaluation so reloading never drops local media", async () => {
    const firstSpecifier = "./sanitizeHtml.ts?reload-check=1";
    const secondSpecifier = "./sanitizeHtml.ts?reload-check=2";
    const firstMod = (await import(
      /* @vite-ignore */ firstSpecifier
    )) as typeof import("./sanitizeHtml.ts");
    const secondMod = (await import(
      /* @vite-ignore */ secondSpecifier
    )) as typeof import("./sanitizeHtml.ts");
    expect(firstMod).not.toBe(secondMod);

    const firstEntries = new WeakMap<Element, LocalMarkdownMedia>();
    const firstFragment = firstMod.sanitizeMarkdownMediaHtml(
      '<img src="/work/first.png" alt="First">',
      firstEntries,
    );
    expect(firstFragment).toBeInstanceOf(DocumentFragment);

    const secondEntries = new WeakMap<Element, LocalMarkdownMedia>();
    const secondFragment = secondMod.sanitizeMarkdownMediaHtml(
      '<img src="/work/chart.png" alt="Chart">',
      secondEntries,
    );
    expect(secondFragment).toBeInstanceOf(DocumentFragment);
    if (typeof secondFragment === "string") throw new Error("Expected a document fragment");
    const img = secondFragment.querySelector("img");
    expect(img).not.toBeNull();
    expect(secondEntries.get(img!)).toEqual({
      path: "/work/chart.png",
      mediaKind: "image",
      alt: "Chart",
    });
  });

  it("preserves safe table alignment/span and image sizing attributes while blocking unsafe URIs", () => {
    const input = [
      '<table><tbody><tr><td align="right" colspan="2" rowspan="2">Cell</td></tr></tbody></table>',
      '<img src="/api/assets/x" width="10" height="4" loading="lazy" decoding="async" alt="ok">',
      '<img src="https://evil.example/a.png" width="10" alt="remote">',
      '<a href="javascript:alert(1)">bad</a>',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);
    const doc = new DOMParser().parseFromString(clean, "text/html");
    const td = doc.querySelector("td");
    expect(td?.getAttribute("align")).toBe("right");
    expect(td?.getAttribute("colspan")).toBe("2");
    expect(td?.getAttribute("rowspan")).toBe("2");

    const img = doc.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/assets/x");
    expect(img?.getAttribute("width")).toBe("10");
    expect(img?.getAttribute("height")).toBe("4");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");

    expect(clean).not.toContain("evil.example");
    expect(clean).not.toContain("javascript:");
  });

  it("blocks escaped CSS urls, comments, image-set/image(), and arbitrary --hls-* values in inline styles", () => {
    const input = [
      '<span id="s1" style="color:u\\72l(https://evil.test/a)">a</span>',
      '<span id="s2" style="color:u/*x*/rl(https://evil.test/b)">b</span>',
      '<span id="s3" style="color:image-set(\'https://evil.test/c.png\' 1x)">c</span>',
      '<span id="s4" style="color:image(\'https://evil.test/d.png\')">d</span>',
      '<span id="s5" style="--hls-dark:#34d399; --hls-bad:var(--secret); --hls-url:url(https://evil.test/e)">e</span>',
    ].join("");

    const clean = sanitizeMarkdownHtml(input);
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toContain("image-set");
    expect(clean).not.toContain("image(");
    expect(clean).not.toContain("--hls-bad");
    expect(clean).not.toContain("--hls-url");
    expect(clean).toContain("--hls-dark:#34d399");
  });

  it("localizes task-list checkbox aria-labels for Serbian", async () => {
    await setLanguage("sr-Cyrl");
    try {
      const clean = sanitizeMarkdownHtml(
        '<ul><li><input type="checkbox" checked disabled> Done</li><li><input type="checkbox" disabled> Open</li></ul>',
      );
      const doc = new DOMParser().parseFromString(clean, "text/html");
      const inputs = Array.from(doc.querySelectorAll("input"));
      expect(inputs[0]?.getAttribute("aria-label")).toBe("Завршен задатак");
      expect(inputs[1]?.getAttribute("aria-label")).toBe("Незавршен задатак");
    } finally {
      await setLanguage("en");
    }
  });
});

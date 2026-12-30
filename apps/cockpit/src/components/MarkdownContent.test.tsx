import { act } from "react";
import type { WireAssetCreateMarkdownMediaUrlsInput } from "@hobotnica/contracts/cockpitWireTypes";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { sanitizeMarkdownHtml } from "../markdown/sanitizeHtml.ts";
import { getCachedWordsMarkdown, loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  COCKPIT_HTML_RENDER_THEME,
  HtmlRenderFrame,
  buildCockpitHtmlRenderThemeFragment,
} from "./HtmlRenderFrame.tsx";
import {
  MarkdownContent,
  getCodeBlockSourceText,
  splitSanitizedHtmlSegments,
} from "./MarkdownContent.tsx";
import { MermaidDiagram, sanitizeDiagramSvg } from "./MermaidDiagram.tsx";
import { UnifiedDiffView, parseUnifiedDiffLines } from "./UnifiedDiffView.tsx";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

const XSS_POCS: ReadonlyArray<{ readonly name: string; readonly markdown: string }> = [
  {
    name: "raw div followed by escaped img entity and fenced code block",
    markdown: '<div>x</div>\n&lt;img src=x onerror="window.__pwned=1"&gt;\n\n```js\n1\n```',
  },
  {
    name: "stray closing paragraph followed by escaped img entity and fenced code block",
    markdown: '</p>&lt;img src=x onerror="window.__pwned=1"&gt;\n\n```js\n1\n```',
  },
  {
    name: "forbidden form tag wrapping escaped img entity and fenced code block",
    markdown: '<form>&lt;img src=x onerror="window.__pwned=1"&gt;</form>\n\n```js\n1\n```',
  },
];

async function flushAsyncRender(): Promise<void> {
  await act(async () => {
    await loadWordsMarkdown();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("MarkdownContent inline code", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("selects the whole inline snippet on double-click and leaves prose and code blocks alone", async () => {
    act(() =>
      root.render(
        <MarkdownContent markdown={"Run `vp test run --watch` now\n\n```text\nblock\n```"} />,
      ),
    );
    await flushAsyncRender();
    const selected = (selector: string) => {
      document.getSelection()?.removeAllRanges();
      act(() => {
        container
          .querySelector(selector)!
          .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      return document.getSelection()?.toString();
    };
    expect(selected("p code")).toBe("vp test run --watch");
    expect(selected("p")).toBe("");
    expect(selected("pre code")).toBe("");
  });
});

describe("MarkdownContent XSS and link hardening", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    delete (window as { __pwned?: unknown }).__pwned;
  });

  afterEach(() => {
    delete (window as { __pwned?: unknown }).__pwned;
  });

  it.each(XSS_POCS)("neutralizes stored XSS PoC end-to-end: $name", async (poc) => {
    const words = await loadWordsMarkdown();
    const renderedHtml = words.renderHtml(poc.markdown);
    const sanitized = sanitizeMarkdownHtml(renderedHtml);
    const segments = splitSanitizedHtmlSegments(sanitized);

    for (const segment of segments) {
      if (segment.kind === "html") {
        expect(segment.html.toLowerCase()).not.toContain("<img");
        const checkDoc = new DOMParser().parseFromString(segment.html, "text/html");
        expect(checkDoc.querySelector("img")).toBeNull();
        expect(checkDoc.querySelector("[onerror]")).toBeNull();
      }
    }

    act(() => {
      root.render(<MarkdownContent markdown={poc.markdown} />);
    });
    await flushAsyncRender();

    expect(container.querySelector("img")).toBeNull();
    const allElements = Array.from(container.querySelectorAll("*"));
    for (const el of allElements) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase()).not.toBe("onerror");
      }
    }
    expect((window as { __pwned?: unknown }).__pwned).toBeUndefined();
    expect(container.textContent).toContain('<img src=x onerror="window.__pwned=1">');
  });

  it("strips arbitrary Tailwind classes, drops id attributes, keeps language-* classes, and blocks external images", async () => {
    const markdown = [
      '<div class="fixed inset-0 z-50" id="evil">hi</div>',
      "",
      '<img src="https://evil.example/pixel.png" alt="tracker">',
      "",
      '<img src="/api/assets/tok-1/safe.png" alt="local">',
      "",
      "```ts",
      "const ok = 1;",
      "```",
    ].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });
    await flushAsyncRender();

    expect(container.querySelector("#evil")).toBeNull();
    expect(container.querySelector(".fixed")).toBeNull();
    expect(container.querySelector(".z-50")).toBeNull();
    expect(container.textContent).toContain("hi");

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.some((img) => (img.getAttribute("src") ?? "").startsWith("http"))).toBe(false);
    expect(imgs.some((img) => img.getAttribute("src") === "/api/assets/tok-1/safe.png")).toBe(true);

    const sanitizedCode = sanitizeMarkdownHtml('<code class="language-ts fixed">x</code>');
    expect(sanitizedCode).toContain('class="language-ts"');
    expect(sanitizedCode).not.toContain("fixed");
  });

  it("reuses sanitized segments on remount and still blocks remote images and event handlers", async () => {
    const engine = await loadWordsMarkdown();
    const renderHtml = vi.spyOn(engine, "renderHtml");
    const markdown = [
      "Cache sanitization check",
      '<img src="/api/assets/cache/safe.png" onerror="window.__pwned=1">',
      '<img src="https://evil.example/cache.png" onload="window.__pwned=1">',
      "```ts\nconst cache = true;\n```",
    ].join("\n\n");

    let initialCalls = 0;
    for (const key of ["initial", "remount"]) {
      act(() =>
        root.render(<MarkdownContent key={key} markdown={markdown} projectRoot={`/${key}`} />),
      );
      expect(container.querySelector('img[src="/api/assets/cache/safe.png"]')).not.toBeNull();
      expect(container.querySelector('img[src^="https:"], [onerror], [onload]')).toBeNull();
      expect(container.textContent).toContain("Cache sanitization check");
      if (key === "initial") initialCalls = renderHtml.mock.calls.length;
    }
    expect(renderHtml).toHaveBeenCalledTimes(initialCalls);
  });

  it("re-parses only the streaming tail and keeps settled nodes and the selection", async () => {
    const engine = await loadWordsMarkdown();
    const renderHtml = vi.spyOn(engine, "renderHtml");
    const settled = Array.from({ length: 40 }, (_, index) => `Settled paragraph ${index}.\n\n`);
    const render = (tail: string, streaming = true) =>
      act(() =>
        root.render(<MarkdownContent markdown={settled.join("") + tail} streaming={streaming} />),
      );
    vi.useFakeTimers();
    try {
      render("Tail");
      const paragraph = container.querySelector("p")!;
      document.getSelection()!.selectAllChildren(paragraph);
      renderHtml.mockClear();

      render("Tail grows");
      act(() => vi.advanceTimersByTime(80));
      expect(container.textContent).toContain("Tail grows");
      expect(renderHtml.mock.calls).toEqual([["Tail grows"]]);
      render("Tail grows.\n\nNext", false);
      expect(renderHtml.mock.calls.slice(1)).toEqual([["Tail grows.\n\n"], ["Next"]]);

      expect(container.querySelector("p")).toBe(paragraph);
      expect(document.getSelection()!.toString()).toBe("Settled paragraph 0.");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "isolates cached local media when the first author is trusted: %s",
    async (first) => {
      const mintMarkdownMediaUrls = vi.fn(
        async ({ paths }: WireAssetCreateMarkdownMediaUrlsInput) =>
          paths.map((path: string) => ({
            path,
            relativeUrl: "/api/assets/token/local.png",
            expiresAt: Date.now() + 60_000,
          })),
      );
      const previous = useCockpitStore.getState().mintMarkdownMediaUrls;
      useCockpitStore.setState({ mintMarkdownMediaUrls });
      try {
        await loadWordsMarkdown();
        const markdown = `![local](/workspace/cache-${first}.png)`;
        for (const allowLocalMedia of [first, !first]) {
          await act(async () => {
            root.render(
              <MarkdownContent
                markdown={markdown}
                threadId="thread-cache"
                messageId={`message-cache-${first}`}
                allowLocalMedia={allowLocalMedia}
              />,
            );
          });
          expect(container.querySelector("img")?.getAttribute("src")).toBe(
            allowLocalMedia ? "/api/assets/token/local.png" : undefined,
          );
        }
        expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(1);
      } finally {
        useCockpitStore.setState({ mintMarkdownMediaUrls: previous });
      }
    },
  );

  it("batches final local media, deduplicates paths, and retries an unavailable URL once", async () => {
    let version = 0;
    const mintMarkdownMediaUrls = vi.fn(
      async ({ paths }: WireAssetCreateMarkdownMediaUrlsInput) => {
        const token = ++version;
        return paths.map((path: string) => ({
          path,
          relativeUrl: `/api/assets/${token}/${path.split("/").at(-1)}`,
          expiresAt: Date.now() + 60_000,
        }));
      },
    );
    const previous = useCockpitStore.getState().mintMarkdownMediaUrls;
    useCockpitStore.setState({ mintMarkdownMediaUrls });
    try {
      const markdown = [
        "- **![nested](/workspace/nested.png)** and ![duplicate](/workspace/nested.png)",
        "- ![clip](/workspace/clip.webm) ![sound](/workspace/sound.wav)",
        "",
        "> ![quoted](/workspace/quoted.png)",
        "",
        '<span data-local-media="/workspace/forged.png">forged</span>',
        "![remote](https://example.net/pixel.png)",
        "",
        "```ts",
        "const ok = 1;",
        "```",
      ].join("\n");
      await loadWordsMarkdown();
      const render = (streaming: boolean) =>
        act(async () => {
          root.render(
            <MarkdownContent
              markdown={markdown}
              threadId="thread-mix"
              messageId="message-mix"
              allowLocalMedia
              streaming={streaming}
            />,
          );
        });
      await render(true);
      expect(mintMarkdownMediaUrls).not.toHaveBeenCalled();
      expect(container.querySelector("img,video,audio")).toBeNull();
      await render(false);
      expect(mintMarkdownMediaUrls).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-mix",
        messageId: "message-mix",
        paths: ["/workspace/nested.png"],
      });
      expect(container.querySelector("li strong img")?.getAttribute("alt")).toBe("nested");
      expect(container.querySelectorAll("img")).toHaveLength(2);
      expect(container.querySelector("video,audio")).toBeNull();
      const mediaButtons = [...container.querySelectorAll("li button[type=button]")];
      expect(
        mediaButtons.map((button) => [button.textContent, button.getAttribute("title")]),
      ).toEqual([
        ["clip", "/workspace/clip.webm"],
        ["sound", "/workspace/sound.wav"],
      ]);
      expect(container.querySelector("[data-local-media], blockquote img")).toBeNull();
      expect(container.querySelector("pre")).not.toBeNull();
      const failImages = () =>
        act(async () => {
          for (const image of container.querySelectorAll("img"))
            image.dispatchEvent(new Event("error"));
        });
      await failImages();
      expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(2);
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/api/assets/2/nested.png");
      await failImages();
      expect(container.querySelector("img")).toBeNull();
      expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(2);
    } finally {
      useCockpitStore.setState({ mintMarkdownMediaUrls: previous });
    }
  });

  it("preserves a results table with a local screenshot in one cell", async () => {
    const mintMarkdownMediaUrls = vi.fn(async ({ paths }: WireAssetCreateMarkdownMediaUrlsInput) =>
      paths.map((path) => ({
        path,
        relativeUrl: "/api/assets/results/screenshot.png",
        expiresAt: Date.now() + 60_000,
      })),
    );
    const previous = useCockpitStore.getState().mintMarkdownMediaUrls;
    useCockpitStore.setState({ mintMarkdownMediaUrls });
    try {
      await loadWordsMarkdown();
      await act(async () => {
        root.render(
          <MarkdownContent
            markdown={[
              "| Check | Evidence |",
              "| --- | ---: |",
              "| Build | Screenshot ![Build output](/work/screenshot.png) |",
              "| Tests | Passed |",
            ].join("\n")}
            threadId="thread-results"
            messageId="message-results"
            allowLocalMedia
          />,
        );
      });
      const table = container.querySelector(".md-table-scroll > table");
      expect(
        [...table!.querySelectorAll("thead > tr > th")].map((cell) => cell.textContent),
      ).toEqual(["Check", "Evidence"]);
      expect(
        [...table!.querySelectorAll("tbody > tr > td")].map((cell) => cell.textContent?.trim()),
      ).toEqual(["Build", "Screenshot", "Tests", "Passed"]);
      expect(table!.querySelector("tbody > tr > td > img")?.getAttribute("src")).toBe(
        "/api/assets/results/screenshot.png",
      );
      expect(table!.querySelector("tbody > tr > td > div")).toBeNull();
      expect(table!.querySelector("tbody > tr > td > span")?.textContent?.trim()).toBe(
        "Screenshot",
      );
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      try {
        const copy = Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent === "Copy HTML",
        );
        await act(async () => copy!.click());
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining("<table>"));
        expect(writeText.mock.calls[0]![0]).not.toContain("/api/assets/");
      } finally {
        vi.unstubAllGlobals();
      }
      expect(mintMarkdownMediaUrls).toHaveBeenCalledExactlyOnceWith({
        threadId: "thread-results",
        messageId: "message-results",
        paths: ["/work/screenshot.png"],
      });
    } finally {
      useCockpitStore.setState({ mintMarkdownMediaUrls: previous });
    }
  });

  it("prevents SPA and hash navigation on ignored query and fragment links while allowing mailto", async () => {
    const markdown =
      "[Query](?foo=1), [Section](#overview), [Hijack](#thread=thr_evil), [Attn](#attention), and [Mail](mailto:dev@example.com)";

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });
    await flushAsyncRender();

    const anchors = Array.from(container.querySelectorAll("a"));
    const byHref = (href: string) => anchors.find((anchor) => anchor.getAttribute("href") === href);

    const initialHash = window.location.hash;
    for (const href of ["?foo=1", "#overview", "#thread=thr_evil", "#attention"]) {
      const anchor = byHref(href);
      expect(anchor, href).toBeDefined();
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        anchor!.dispatchEvent(click);
      });
      expect(click.defaultPrevented, href).toBe(true);
    }
    expect(window.location.hash).toBe(initialHash);

    const mailAnchor = byHref("mailto:dev@example.com");
    expect(mailAnchor).toBeDefined();
    let preventedByMarkdown: boolean | null = null;
    const observeMailClick = (event: Event) => {
      preventedByMarkdown = event.defaultPrevented;
      event.preventDefault();
    };
    container.addEventListener("click", observeMailClick);
    try {
      const mailClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        mailAnchor!.dispatchEvent(mailClick);
      });
      expect(preventedByMarkdown).toBe(false);
    } finally {
      container.removeEventListener("click", observeMailClick);
    }
  });

  it("preserves target and rel on promoted anchor containers wrapping local media or code", async () => {
    const mintMarkdownMediaUrls = vi.fn(async ({ paths }: WireAssetCreateMarkdownMediaUrlsInput) =>
      paths.map((path) => ({
        path,
        relativeUrl: "/api/assets/promoted/chart.png",
        expiresAt: Date.now() + 60_000,
      })),
    );
    const previous = useCockpitStore.getState().mintMarkdownMediaUrls;
    useCockpitStore.setState({ mintMarkdownMediaUrls });
    try {
      await loadWordsMarkdown();
      const markdown = [
        "[![Chart](/work/chart.png)](https://example.com/docs)",
        "",
        "[![Local](/work/chart.png)](/local/doc.md)",
        "",
        '<a href="https://example.com/code"><pre><code>const x = 1;</code></pre></a>',
      ].join("\n");
      await act(async () => {
        root.render(
          <MarkdownContent
            markdown={markdown}
            threadId="thread-promoted-link"
            messageId="message-promoted-link"
            allowLocalMedia
          />,
        );
      });
      const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]"));
      const externalMediaLink = anchors.find(
        (anchor) => anchor.getAttribute("href") === "https://example.com/docs",
      );
      expect(externalMediaLink?.getAttribute("target")).toBe("_blank");
      expect(externalMediaLink?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(externalMediaLink?.querySelector("img")?.getAttribute("src")).toBe(
        "/api/assets/promoted/chart.png",
      );

      const externalCodeLink = anchors.find(
        (anchor) => anchor.getAttribute("href") === "https://example.com/code",
      );
      expect(externalCodeLink?.getAttribute("target")).toBe("_blank");
      expect(externalCodeLink?.getAttribute("rel")).toBe("noopener noreferrer");

      const localMediaLink = anchors.find(
        (anchor) => anchor.getAttribute("href") === "/local/doc.md",
      );
      expect(localMediaLink?.hasAttribute("target")).toBe(false);
      expect(localMediaLink?.hasAttribute("rel")).toBe(false);
    } finally {
      useCockpitStore.setState({ mintMarkdownMediaUrls: previous });
    }
  });

  it("preserves GFM table column alignment attributes", async () => {
    await loadWordsMarkdown();
    const markdown = ["| Left | Center | Right |", "| :-- | :-: | --: |", "| a | b | c |"].join(
      "\n",
    );

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });

    const headers = Array.from(container.querySelectorAll("thead th"));
    const cells = Array.from(container.querySelectorAll("tbody td"));
    expect(headers.map((el) => el.getAttribute("align"))).toEqual(["left", "center", "right"]);
    expect(cells.map((el) => el.getAttribute("align"))).toEqual(["left", "center", "right"]);
  });

  it("renders mermaid fences via lazy MermaidDiagram with Source + Fit/100% toggles on valid diagrams and hides Source toggle on error fallback", async () => {
    // jsdom lacks canvas 2D context; provide a local measureText stub so pele layout runs without stderr noise.
    using _canvasContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D);
    const validMarkdown = ["```mermaid", "flowchart LR", "  A[Start] --> B[End]", "```"].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={validMarkdown} />);
    });
    await flushAsyncRender();
    await act(async () => {
      const pele = await import("pele/lazy");
      await pele.load("flowchart");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    expect(container.textContent).toContain("mermaid");
    const diagramHost = container.querySelector<HTMLDivElement>('[data-mermaid-diagram="true"]');
    expect(diagramHost?.className).toContain("[&_svg]:max-w-full");

    const scaleToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show diagram at 100% scale"]',
    );
    expect(scaleToggle).not.toBeNull();
    act(() => {
      scaleToggle!.click();
    });
    expect(diagramHost?.className).toContain("[&_svg]:max-w-none");
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Fit diagram to width"]'),
    ).not.toBeNull();

    const sourceToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show Mermaid source"]',
    );
    expect(sourceToggle).not.toBeNull();
    act(() => {
      sourceToggle!.click();
    });
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Show rendered diagram"]'),
    ).not.toBeNull();

    // Invalid diagram (fresh mount) falls back to error + source and hides the Source/Diagram toggle so it never flips to "Diagram".
    const invalidMarkdown = ["```mermaid", "not-a-valid-diagram %%%", "```"].join("\n");
    act(() => {
      root.render(<MarkdownContent key="invalid-mermaid" markdown={invalidMarkdown} />);
    });
    await flushAsyncRender();
    await act(async () => {
      await import("pele/lazy");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    expect(container.textContent).toContain("not-a-valid-diagram %%%");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Mermaid render failed",
    );
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Show Mermaid source"]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Show rendered diagram"]'),
    ).toBeNull();
  });

  it("sanitizeDiagramSvg strips foreignObject, form, SMIL/use/feImage, unsafe styles, non-pele classes, and non-local paint URLs while preserving local #fragment references", () => {
    const dirtySvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
      '<g id="g-url" class="pele-node fixed z-50" style="background:url(https://evil.example/x);position:fixed"><rect width="10" height="10" /></g>',
      '<g id="g-imgset" class="hidden" style="background-image:image-set(\'https://evil.example/a.png\' 1x)"></g>',
      '<g id="g-img" style="background:image(\'https://evil.example/img.png\')"></g>',
      '<g id="g-anim" style="animation:spin 1s infinite"></g>',
      '<g id="g-anim-name" style="animation-name:spin"></g>',
      '<g id="g-escape" style="background:u\\72 l(https://evil.example/b.png)"></g>',
      '<g id="g-comment" style="background:u/**/rl(https://evil.example/c.png)"></g>',
      '<path id="p-external" fill="url(https://evil.example/p.svg#g)" stroke="url(//evil.example/s.svg#s)" filter="url(https://evil.example/f.svg#f)" mask="url(/other.svg#m)" clip-path="url(data:image/svg+xml,%3Csvg/%3E)" color-profile="url(https://evil.example/p.icc)" marker-start="url(https://evil.example/a.svg#a)" marker-mid="url(https://evil.example/b.svg#b)" marker-end="url(https://evil.example/c.svg#c)" d="M0 0 L10 10" />',
      '<path id="p-escaped-fill" fill="u\\72l(https://evil.example/escaped.svg#g)" stroke="u/*x*/rl(https://evil.example/c.svg#s)" d="M0 0 L1 1" />',
      '<path id="p-local" fill="url(#grad-1)" stroke="#334455" filter="url(\'#shadow_1\')" mask="url(&quot;#mask-2&quot;)" marker-end="url(#arrow_end)" d="M0 0 L5 5" />',
      '<animate attributeName="opacity" from="0" to="1" dur="1s" repeatCount="indefinite" />',
      '<animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s" repeatCount="indefinite" />',
      '<animateMotion path="M0 0 L10 10" dur="1s"><mpath href="#p-local" /></animateMotion>',
      '<set attributeName="visibility" to="hidden" />',
      '<filter id="f-bad"><feImage href="https://evil.example/x.png" /></filter>',
      '<foreignObject width="100" height="50"><div>injected</div></foreignObject>',
      '<form action="https://evil.example/steal"><input name="tok" /></form>',
      '<use xlink:href="https://evil.example/sprite.svg#x" href="https://evil.example/sprite.svg#y" />',
      '<text x="4" y="12">Safe label</text>',
      "</svg>",
    ].join("");

    const fragment = sanitizeDiagramSvg(dirtySvg);
    const host = document.createElement("div");
    host.appendChild(fragment);

    expect(host.querySelector("svg")).not.toBeNull();
    expect(host.querySelector("rect")).not.toBeNull();
    expect(host.textContent).toContain("Safe label");
    expect(host.querySelector("foreignObject")).toBeNull();
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("input")).toBeNull();
    expect(host.querySelector("animate")).toBeNull();
    expect(host.querySelector("animateTransform")).toBeNull();
    expect(host.querySelector("animateMotion")).toBeNull();
    expect(host.querySelector("set")).toBeNull();
    expect(host.querySelector("mpath")).toBeNull();
    expect(host.querySelector("feImage")).toBeNull();
    expect(host.querySelector("use")).toBeNull();
    expect(host.innerHTML).not.toContain("evil.example");
    expect(host.innerHTML).not.toContain("position:fixed");
    expect(host.innerHTML).not.toContain("xlink:href");
    expect(host.querySelector("#g-url")?.getAttribute("class")).toBe("pele-node");
    expect(host.querySelector("#g-imgset")?.hasAttribute("class")).toBe(false);
    for (const id of [
      "g-url",
      "g-imgset",
      "g-img",
      "g-anim",
      "g-anim-name",
      "g-escape",
      "g-comment",
    ]) {
      expect(host.querySelector(`#${id}`)?.hasAttribute("style"), id).toBe(false);
    }

    const externalPath = host.querySelector("#p-external")!;
    for (const attr of [
      "fill",
      "stroke",
      "filter",
      "mask",
      "clip-path",
      "color-profile",
      "marker-start",
      "marker-mid",
      "marker-end",
    ]) {
      expect(externalPath.hasAttribute(attr), `expected ${attr} to be stripped`).toBe(false);
    }

    const escapedPath = host.querySelector("#p-escaped-fill")!;
    expect(escapedPath.hasAttribute("fill")).toBe(false);
    expect(escapedPath.hasAttribute("stroke")).toBe(false);

    const localPath = host.querySelector("#p-local")!;
    expect(localPath.getAttribute("fill")).toBe("url(#grad-1)");
    expect(localPath.getAttribute("stroke")).toBe("#334455");
    expect(localPath.getAttribute("filter")).toBe("url('#shadow_1')");
    expect(localPath.getAttribute("mask")).toBe('url("#mask-2")');
    expect(localPath.getAttribute("marker-end")).toBe("url(#arrow_end)");
  });

  it("strips injected Tailwind classes from pele classDef definitions end-to-end", async () => {
    using _canvasContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (text: string) => ({ width: text.length * 7 }),
    } as unknown as CanvasRenderingContext2D);
    await import("pele/lazy").then((pele) => pele.load("flowchart"));
    const source = [
      "flowchart LR",
      "  classDef fixed fill:#223344",
      "  A[Start]:::fixed --> B[End]",
    ].join("\n");

    act(() => {
      root.render(<MermaidDiagram source={source} />);
    });
    await act(async () => {
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    const svg = container.querySelector("[data-mermaid-diagram] svg");
    expect(svg).not.toBeNull();
    expect(svg?.querySelector(".fixed")).toBeNull();
    expect(svg?.querySelector('[class*="pele-"]')).not.toBeNull();
  });

  it("waits for streaming Mermaid edits to settle and renders the final source immediately", async () => {
    await import("pele/lazy").then((pele) => pele.load("flowchart"));
    vi.useFakeTimers();
    const render = (label: string, streaming = true) =>
      act(async () =>
        root.render(
          <MermaidDiagram
            source={"flowchart LR\n  A[Start] --> B[" + label + "]"}
            streaming={streaming}
          />,
        ),
      );
    await render("First");
    await render("Second");
    const svg = () => container.querySelector("[data-mermaid-diagram] svg");
    expect(svg()).toBeNull();
    await act(async () => vi.advanceTimersByTime(350));
    expect(svg()?.textContent).toContain("Second");
    await render("Third");
    expect(svg()?.textContent).toContain("Second");
    await render("Final", false);
    expect(svg()?.textContent).toContain("Final");
  });

  it("MermaidDiagram keeps the last valid SVG visible during brief streaming edits and settles errors after 300ms", async () => {
    vi.useFakeTimers();
    await import("pele/lazy").then((pele) => pele.load("flowchart"));

    act(() => {
      root.render(<MermaidDiagram source={"flowchart LR\n  A[Start] --> B[End]"} />);
    });
    await act(async () => {
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    const diagramHost = container.querySelector<HTMLDivElement>('[data-mermaid-diagram="true"]');
    expect(diagramHost?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Transient broken streaming input keeps the previous valid SVG visible without flashing an error.
    act(() => {
      root.render(<MermaidDiagram source="not-a-valid-diagram %%%" />);
    });
    await act(async () => {
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });
    expect(diagramHost?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // After 300ms without recovery, the settled error surfaces.
    act(() => {
      vi.advanceTimersByTime(310);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Mermaid render failed",
    );
    vi.useRealTimers();
  });

  it("wraps wide markdown tables in .md-table-scroll while stripping XSS payloads inside table cells", async () => {
    const markdown = [
      "| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      '| A | <img src="x" onerror="window.__pwned=1"> | &lt;img src=x onerror="window.__pwned=1"&gt; | <script>window.__pwned=1</script> | [bad](javascript:alert(1)) | WideValueSix | WideValueSeven | WideValueEight |',
      "",
      "```ts",
      "const tableCheck = true;",
      "```",
      "",
      "| K | V |",
      "| --- | --- |",
      "| safe | value |",
    ].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });
    await flushAsyncRender();

    const scrollWrappers = Array.from(container.querySelectorAll(".md-table-scroll"));
    expect(scrollWrappers).toHaveLength(2);
    for (const wrapper of scrollWrappers) {
      expect(wrapper.querySelector("table")).not.toBeNull();
    }

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    for (const el of Array.from(container.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase()).not.toBe("onerror");
        if (attr.name.toLowerCase() === "href") {
          expect(attr.value.toLowerCase()).not.toContain("javascript:");
        }
      }
    }
    expect((window as { __pwned?: unknown }).__pwned).toBeUndefined();
    expect(container.textContent).toContain("WideValueEight");
    expect(container.textContent).toContain('<img src=x onerror="window.__pwned=1">');

    // Also verify standalone table without fenced code blocks wraps cleanly and keeps foster-parented XSS neutralized.
    const standalone =
      '<table>&lt;img src=x onerror="window.__pwned=1"&gt;<tr><td>cell</td></tr></table>';
    const sanitizedStandalone = sanitizeMarkdownHtml(standalone);
    const segments = splitSanitizedHtmlSegments(sanitizedStandalone);
    expect(segments.map((segment) => segment.kind)).toContain("table");
    for (const segment of segments) {
      if (segment.kind !== "table" && segment.kind !== "html") continue;
      const checkDoc = new DOMParser().parseFromString(segment.html, "text/html");
      if (segment.kind === "table")
        expect(checkDoc.querySelector("table td")?.textContent).toBe("cell");
      expect(checkDoc.querySelector("img")).toBeNull();
      expect(checkDoc.querySelector("[onerror]")).toBeNull();
    }
  });

  it("previews only the outer settled Markdown fence and keeps source intact", async () => {
    const markdown = [
      "~~~~markdown",
      "**Title**",
      "![local](/tmp/view.png)",
      "```md",
      "*inner*",
      "```",
      "~~~~",
    ].join("\n");
    const toggle = (label: string) =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === label,
      );
    act(() => root.render(<MarkdownContent markdown={markdown} streaming />));
    await flushAsyncRender();
    expect(toggle("Preview")).toBeUndefined();
    act(() => root.render(<MarkdownContent markdown={markdown} />));
    const code = container.querySelector("[data-code-block]");
    act(() => toggle("Preview")!.click());
    expect(container.querySelector("strong")?.textContent).toBe("Title");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelectorAll("[data-code-block]")).toHaveLength(2);
    expect(toggle("Preview")).toBeUndefined();
    expect(getCodeBlockSourceText(code)).toContain("**Title**");
    act(() => toggle("Source")!.click());
    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelectorAll("[data-code-block]")).toHaveLength(1);
  });

  it("copies aligned cells, sanitized HTML source and a dual-format rich clipboard item", async () => {
    const markdown =
      "| Name | N |\n| --- | --- |\n| **A** | 1 |\n| Longer | [2](javascript:evil) |";
    act(() => root.render(<MarkdownContent markdown={markdown} />));
    await flushAsyncRender();
    const [text, html] = container.querySelectorAll("button");
    const writeText = vi.fn().mockResolvedValue(undefined);
    const write = vi.fn().mockResolvedValue(undefined);
    const item = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText, write } });
    vi.stubGlobal("ClipboardItem", undefined);
    try {
      await act(async () => text!.click());
      const aligned = "Name    N\nA       1\nLonger  2";
      expect(writeText).toHaveBeenCalledWith(aligned);
      await act(async () => html!.click());
      const markup = writeText.mock.calls[1]![0];
      expect(markup).toMatch(/^<table>/u);
      expect(markup).toContain("<strong>A</strong>");
      expect(markup).not.toContain("javascript:");
      vi.stubGlobal("ClipboardItem", item);
      await act(async () => html!.click());
      expect(write).toHaveBeenCalledOnce();
      expect(item).toHaveBeenCalledWith({
        "text/html": expect.objectContaining({ type: "text/html", size: new Blob([markup]).size }),
        "text/plain": expect.objectContaining({ type: "text/plain", size: aligned.length }),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders HighlightedCodeBlock with flush obsidian chrome, ghost Copy button, and interactive line-wrap toggle", async () => {
    const markdown = [
      "```ts",
      'const veryLongLine = "abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz0123456789";',
      "```",
    ].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });
    await flushAsyncRender();

    const wrapBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle line wrap"]',
    );
    const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]');
    expect(wrapBtn).not.toBeNull();
    expect(copyBtn).not.toBeNull();
    expect(wrapBtn?.getAttribute("aria-pressed")).toBe("false");

    const codeContainer = wrapBtn?.closest(".bg-\\[var\\(--surface-code\\)\\]");
    expect(codeContainer).not.toBeNull();
    expect(codeContainer?.innerHTML).not.toContain("border-b");
    expect(codeContainer?.innerHTML).toContain("whitespace-pre");
    expect(codeContainer?.innerHTML).not.toContain("whitespace-pre-wrap");

    act(() => {
      wrapBtn!.click();
    });
    expect(wrapBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(codeContainer?.innerHTML).toContain("whitespace-pre-wrap");
    expect(codeContainer?.innerHTML).toContain("break-words");

    act(() => {
      wrapBtn!.click();
    });
    expect(wrapBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(codeContainer?.innerHTML).not.toContain("whitespace-pre-wrap");
  });

  it("extracts nested <pre> inside <li>, <blockquote>, and <details> into HighlightedCodeBlock", async () => {
    const markdown = [
      "3. Step three",
      "",
      "   ```ts",
      "   const nestedInList = 42;",
      "   ```",
      "",
      "4. Step four",
      "",
      "> Quoted code",
      ">",
      "> ```py",
      "> print('quoted')",
      "> ```",
      "",
      "<details open><summary>Details block</summary>",
      "",
      "```bash",
      "echo ok",
      "```",
      "",
      "</details>",
    ].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });
    await flushAsyncRender();

    const orderedList = container.querySelector("ol");
    expect(orderedList).not.toBeNull();
    expect(orderedList?.getAttribute("start")).toBe("3");
    expect(orderedList?.querySelector('li button[aria-label="Copy code"]')).not.toBeNull();
    expect(orderedList?.textContent).toContain("const nestedInList = 42;");
    expect(orderedList?.textContent).toContain("Step four");

    const blockquote = container.querySelector("blockquote");
    expect(blockquote?.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
    expect(blockquote?.textContent).toContain("print('quoted')");

    const details = container.querySelector("details");
    expect(details?.hasAttribute("open")).toBe(true);
    expect(details?.querySelector("summary")?.textContent).toContain("Details block");
    expect(details?.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
  });

  it("renders GFM task lists as disabled checkboxes and renders synchronously once words WASM is cached", async () => {
    await loadWordsMarkdown();
    expect(getCachedWordsMarkdown()).not.toBeNull();

    const markdown = "- [x] Shipped task\n- [ ] Pending task";
    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });

    // Synchronous render without awaiting async microtasks once cached!
    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]?.checked).toBe(true);
    expect(checkboxes[0]?.disabled).toBe(true);
    expect(checkboxes[0]?.getAttribute("tabindex")).toBe("-1");
    expect(checkboxes[0]?.getAttribute("aria-label")).toBe("Completed task");
    expect(checkboxes[1]?.checked).toBe(false);
    expect(checkboxes[1]?.disabled).toBe(true);
    expect(checkboxes[1]?.getAttribute("aria-label")).toBe("Incomplete task");
  });

  it("applies compact, streaming, caretColorVar, and custom className props", async () => {
    await loadWordsMarkdown();
    act(() => {
      root.render(
        <MarkdownContent
          markdown="Streaming response"
          compact
          streaming
          caretColorVar="--provider-claude"
          className="extra-class"
        />,
      );
    });

    const prose = container.querySelector<HTMLDivElement>(".cockpit-prose");
    expect(prose).not.toBeNull();
    expect(prose?.className).toContain("cockpit-prose-compact");
    expect(prose?.className).toContain("extra-class");
    expect(prose?.getAttribute("data-streaming")).toBe("true");
    expect(prose?.style.getPropertyValue("--stream-caret")).toBe("var(--provider-claude)");
  });

  it("passes full image gallery and clicked index to onOpenImage on multi-image click", async () => {
    await loadWordsMarkdown();
    const onOpenImage = vi.fn();
    const markdown = [
      '<img src="/api/assets/tok-1/a.png" alt="First">',
      "",
      '<img src="/api/assets/tok-2/b.png" alt="Second">',
      "",
      '<img src="/api/assets/tok-3/c.png" alt="Third">',
    ].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} onOpenImage={onOpenImage} />);
    });

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs).toHaveLength(3);

    act(() => {
      imgs[1]!.click();
    });

    expect(onOpenImage).toHaveBeenCalledTimes(1);
    expect(onOpenImage).toHaveBeenCalledWith(
      [
        { src: "/api/assets/tok-1/a.png", name: "First" },
        { src: "/api/assets/tok-2/b.png", name: "Second" },
        { src: "/api/assets/tok-3/c.png", name: "Third" },
      ],
      1,
    );
  });

  it("supports line-number gutter toggle, hides plain language labels, and folds long code blocks >= 40 lines", async () => {
    await loadWordsMarkdown();
    const longLines = Array.from({ length: 45 }, (_, idx) => `line_${idx + 1}()`).join("\n");
    const markdown = ["```", longLines, "```"].join("\n");

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });

    // Plain language label is hidden while line count is shown for >= 12 lines.
    expect(container.textContent).not.toContain("plain");
    expect(container.textContent).toContain("45 lines");
    expect(container.textContent).toContain("line_28()");
    expect(container.textContent).not.toContain("line_45()");

    // Right-click code-block registry preserves full 45-line source even while folded and when line numbers toggle on.
    const codeBlockHost = container.querySelector("[data-code-block]");
    expect(getCodeBlockSourceText(codeBlockHost)).toBe(longLines);

    const expandBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Show all 45 lines"),
    );
    expect(expandBtn).toBeDefined();
    act(() => {
      expandBtn!.click();
    });
    expect(container.textContent).toContain("line_45()");
    expect(container.textContent).toContain("Collapse");

    const lineNumBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle line numbers"]',
    );
    expect(lineNumBtn).not.toBeNull();
    expect(lineNumBtn?.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      lineNumBtn!.click();
    });
    expect(lineNumBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("45");
    expect(getCodeBlockSourceText(codeBlockHost)).toBe(longLines);
  });

  it("preserves code block expansion across remounts when threadId and messageId are provided", async () => {
    await loadWordsMarkdown();
    const longLines = Array.from({ length: 100 }, (_, idx) => `const line_${idx} = ${idx};`).join(
      "\n",
    );
    const markdown = ["```ts", longLines, "```"].join("\n");

    act(() => {
      root.render(
        <MarkdownContent
          key="mount-1"
          markdown={markdown}
          threadId="thread-remount-fold"
          messageId="msg-100-lines"
        />,
      );
    });
    expect(container.querySelector('[data-code-folded="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("const line_80 = 80;");

    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[data-code-fold-toggle="true"]',
    );
    expect(expandBtn).not.toBeNull();
    act(() => {
      expandBtn!.click();
    });
    expect(container.querySelector('[data-code-folded="true"]')).toBeNull();
    expect(container.textContent).toContain("const line_80 = 80;");

    // Unmount and remount (simulating crossing the 600-row timeline cutoff and returning).
    act(() => {
      root.render(null);
    });
    act(() => {
      root.render(
        <MarkdownContent
          key="mount-2"
          markdown={markdown}
          threadId="thread-remount-fold"
          messageId="msg-100-lines"
        />,
      );
    });
    expect(container.querySelector('[data-code-folded="true"]')).toBeNull();
    expect(container.textContent).toContain("const line_80 = 80;");

    // Explicitly collapsing forgets expansion so a later remount starts folded again.
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[data-code-fold-toggle="true"]',
    );
    act(() => {
      collapseBtn!.click();
    });
    act(() => {
      root.render(null);
    });
    act(() => {
      root.render(
        <MarkdownContent
          key="mount-3"
          markdown={markdown}
          threadId="thread-remount-fold"
          messageId="msg-100-lines"
        />,
      );
    });
    expect(container.querySelector('[data-code-folded="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("const line_80 = 80;");
  });

  it("UnifiedDiffView parses unified hunks with dual line numbers, synthesizes oldStr/newStr fallback, and folds huge diffs", () => {
    const unified = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,3 @@ export function demo() {",
      " const keep = 1;",
      "-const oldVal = 2;",
      "+const newVal = 3;",
    ].join("\n");

    const parsed = parseUnifiedDiffLines({ diffStr: unified });
    expect(parsed.find((line) => line.kind === "del")).toMatchObject({
      oldLine: 11,
      newLine: null,
      text: "const oldVal = 2;",
    });
    expect(parsed.find((line) => line.kind === "add")).toMatchObject({
      oldLine: null,
      newLine: 11,
      text: "const newVal = 3;",
    });

    const fallback = parseUnifiedDiffLines({
      oldStr: "a\nb\nc",
      newStr: "a\nB\nc",
    });
    expect(
      fallback.map(
        (line) => `${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}:${line.text}`,
      ),
    ).toEqual(["context:1:1:a", "del:2::b", "add::2:B", "context:3:3:c"]);

    const hugeDiff = [
      "@@ -1,130 +1,130 @@",
      ...Array.from({ length: 130 }, (_, idx) => `+added_line_${idx + 1}`),
    ].join("\n");

    act(() => {
      root.render(<UnifiedDiffView diffStr={hugeDiff} fileName="src/huge.ts" />);
    });

    expect(container.textContent).toContain("src/huge.ts");
    expect(container.textContent).toContain("+130");
    expect(container.textContent).not.toContain("added_line_130");

    const showFullBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Show full diff (131 lines)"),
    );
    expect(showFullBtn).toBeDefined();
    act(() => {
      showFullBtn!.click();
    });
    expect(container.textContent).toContain("added_line_130");
  });

  it("HtmlRenderFrame supports tall render collapse/expand, inspect tool call button, and inline Retry on loadError", async () => {
    const mintAssetUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error("Mint failed"))
      .mockResolvedValueOnce({
        relativeUrl: "/api/assets/tok-html/tall.html",
        expiresAt: 1_900_000_000_000,
      });
    const onOpenImage = vi.fn();
    const onInspectToolCall = vi.fn();
    useCockpitStore.setState({ mintAssetUrl });

    await act(async () => {
      root.render(
        <HtmlRenderFrame
          meta={{ attachmentId: "att-tall-1", title: "Tall Chart", height: 420 }}
          onOpenImage={onOpenImage}
          onInspectToolCall={onInspectToolCall}
          inspectToolCallOpen={false}
        />,
      );
      await Promise.resolve();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mint failed");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    const iframe = container.querySelector("iframe");
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");

    const inspectBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspect tool call"]',
    );
    expect(inspectBtn).not.toBeNull();
    act(() => {
      inspectBtn!.click();
    });
    expect(onInspectToolCall).toHaveBeenCalledTimes(1);

    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse rendered HTML"]',
    );
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn!.click();
    });
    expect(iframe?.className).toContain("hidden");
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Expand rendered HTML"]'),
    ).not.toBeNull();
    expect(COCKPIT_HTML_RENDER_THEME.appearance).toBe("dark");
    expect(buildCockpitHtmlRenderThemeFragment()).toContain("#hobotnica-theme=");
  });

  it("coalesces growing fences, skips unfinished highlighting and flushes completion", async () => {
    const words = await loadWordsMarkdown();
    const highlights = await (
      await import("../markdown/highlightBridge.ts")
    ).loadHighlightsEngine();
    await act(async () => root.render(<MarkdownContent markdown={"~~~ts\nlet warm = 1;\n~~~"} />));
    await act(() => vi.dynamicImportSettled());
    const render = vi.spyOn(words, "renderHtml");
    const highlight = vi.spyOn(highlights, "highlightCodeToHtml");
    vi.useFakeTimers();
    const update = (count: number, streaming = true) =>
      act(() =>
        root.render(
          <MarkdownContent
            markdown={[
              "~~~ts",
              "const x = 1;",
              ...Array.from({ length: count }, (_, i) => String(i)),
            ].join("\n")}
            streaming={streaming}
          />,
        ),
      );
    update(1);
    update(2);
    update(3);
    expect(render).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(150));
    expect(render).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("0\n1\n2");
    expect(highlight).not.toHaveBeenCalled();
    update(4);
    update(5, false);
    expect(container.textContent).toContain("2\n3\n4");
    expect(highlight).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(150));
    expect(render).toHaveBeenCalledTimes(3);

    highlight.mockClear();
    const quoted = "> ```ts\n> const nested = 42;";
    act(() => root.render(<MarkdownContent markdown={quoted} streaming />));
    expect(container.textContent).toContain("const nested = 42;");
    expect(highlight).not.toHaveBeenCalled();
    act(() => root.render(<MarkdownContent markdown={quoted + "\n> ```"} streaming />));
    act(() => vi.advanceTimersByTime(150));
    expect(highlight).toHaveBeenCalledTimes(1);

    // An inner shorter fence (~~~ inside ~~~~) must not trigger highlighting prematurely mid-stream.
    highlight.mockClear();
    const outerFence = "~~~~md\nfoo\n~~~";
    act(() => root.render(<MarkdownContent key="outer-fence" markdown={outerFence} streaming />));
    expect(highlight).not.toHaveBeenCalled();
    act(() =>
      root.render(<MarkdownContent key="outer-fence" markdown={`${outerFence}\n~~~~`} streaming />),
    );
    act(() => vi.advanceTimersByTime(150));
    expect(highlight).toHaveBeenCalledTimes(1);
  });

  it("skips syntax highlighting above the 50 KB character cap and ignores over-long file-pill labels", async () => {
    await loadWordsMarkdown();
    const highlights = await (
      await import("../markdown/highlightBridge.ts")
    ).loadHighlightsEngine();
    await act(async () =>
      root.render(<MarkdownContent markdown={"```ts\nconst warm = 1;\n```"} />),
    );
    await act(() => vi.dynamicImportSettled());

    const highlight = vi.spyOn(highlights, "highlightCodeToHtml");
    highlight.mockClear();
    const hugeLine = `const s = "${"a".repeat(55_000)}";`;
    act(() => {
      root.render(<MarkdownContent key="huge-code" markdown={`\`\`\`ts\n${hugeLine}\n\`\`\``} />);
    });
    expect(highlight).not.toHaveBeenCalled();
    expect(container.querySelector("[data-code-block] pre code")?.textContent).toBe(hugeLine);

    const longLabel = `a.${"a".repeat(600)}@`;
    act(() => {
      root.render(<MarkdownContent key="long-pill" markdown={`[${longLabel}](/repo/file.ts)`} />);
    });
    const anchor = container.querySelector<HTMLAnchorElement>('a[href="/repo/file.ts"]');
    expect(anchor?.textContent).toBe(longLabel);
    expect(anchor?.classList.contains("cockpit-path-pill")).toBe(false);
  });

  it("keeps reference links inside nested containers unsplit and preserves user-opened <details> during streaming", async () => {
    await loadWordsMarkdown();
    act(() => {
      root.render(<MarkdownContent key="nested-ref" markdown={"A [link]\n\n- > [link]: /local"} />);
    });
    const link = container.querySelector<HTMLAnchorElement>('a[href="/local"]');
    expect(link?.textContent).toBe("link");

    const base = "<details><summary>More</summary>\n\nHidden body\n\n</details>\n\nTail";
    act(() => {
      root.render(
        <MarkdownContent
          key="stream-details"
          markdown={base}
          threadId="thread-details"
          messageId="msg-details"
          streaming
        />,
      );
    });
    const details = container.querySelector<HTMLDetailsElement>("details");
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);

    act(() => {
      details!.open = true;
      details!.dispatchEvent(new Event("toggle"));
    });
    expect(details!.open).toBe(true);

    vi.useFakeTimers();
    try {
      act(() => {
        root.render(
          <MarkdownContent
            key="stream-details"
            markdown={`${base} grows further`}
            threadId="thread-details"
            messageId="msg-details"
            streaming
          />,
        );
      });
      act(() => vi.advanceTimersByTime(100));
      const updatedDetails = container.querySelector<HTMLDetailsElement>("details");
      expect(updatedDetails).toBe(details);
      expect(updatedDetails?.open).toBe(true);
      expect(container.textContent).toContain("Tail grows further");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears segment and code-expansion caches when auth status drops", async () => {
    const engine = await loadWordsMarkdown();
    const renderHtml = vi.spyOn(engine, "renderHtml");
    const longLines = Array.from(
      { length: 50 },
      (_, idx) => `const authLine_${idx} = ${idx};`,
    ).join("\n");
    const markdown = `Auth reset check\n\n\`\`\`ts\n${longLines}\n\`\`\``;
    const previousAuthStatus = useCockpitStore.getState().authStatus;

    try {
      useCockpitStore.setState({ authStatus: "authenticated" });
      act(() => {
        root.render(
          <MarkdownContent
            key="auth-1"
            markdown={markdown}
            threadId="thread-auth-reset"
            messageId="msg-auth-reset"
          />,
        );
      });
      const expandBtn = container.querySelector<HTMLButtonElement>(
        'button[data-code-fold-toggle="true"]',
      );
      expect(expandBtn).not.toBeNull();
      act(() => {
        expandBtn!.click();
      });
      expect(container.querySelector('[data-code-folded="true"]')).toBeNull();

      renderHtml.mockClear();
      act(() => {
        root.render(null);
      });
      useCockpitStore.setState({ authStatus: "unauthenticated" });

      act(() => {
        root.render(
          <MarkdownContent
            key="auth-2"
            markdown={markdown}
            threadId="thread-auth-reset"
            messageId="msg-auth-reset"
          />,
        );
      });
      expect(renderHtml).toHaveBeenCalled();
      expect(container.querySelector('[data-code-folded="true"]')).not.toBeNull();
    } finally {
      useCockpitStore.setState({ authStatus: previousAuthStatus });
    }
  });

  it("lazily loads highlightBridge for fenced code blocks and renders subsequent blocks synchronously with zero flash", async () => {
    await loadWordsMarkdown();
    const firstMarkdown = "```ts\nconst alpha = 1;\n```";

    act(() => {
      root.render(<MarkdownContent key="hl-1" markdown={firstMarkdown} />);
    });
    await act(async () => {
      const bridge = await import("../markdown/highlightBridge.ts");
      await bridge.loadHighlightsEngine();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    });
    expect(container.querySelector("[data-code-block] span[style]")).not.toBeNull();

    // Second mount renders syntax-highlighted spans synchronously without awaiting async microtasks.
    const secondMarkdown = "```ts\nexport const beta = 2;\n```";
    act(() => {
      root.render(<MarkdownContent key="hl-2" markdown={secondMarkdown} />);
    });
    expect(container.querySelector("[data-code-block] span[style]")).not.toBeNull();
    expect(container.textContent).toContain("export const beta = 2;");
  });

  it("enhances local file:line path links into compact path pills while preserving textContent, openInEditor click handling, and prose-labeled links", async () => {
    await loadWordsMarkdown();
    const openInEditor = vi.fn(async () => undefined);
    const previousOpenInEditor = useCockpitStore.getState().openInEditor;
    useCockpitStore.setState({ openInEditor });

    try {
      const markdown = [
        "Inspect [apps/cockpit/src/components/Timeline.tsx:42](/repo/apps/cockpit/src/components/Timeline.tsx:42),",
        "[Timeline.tsx:42-58](file:///repo/apps/cockpit/src/components/Timeline.tsx#L42-L58),",
        "[src/foo.ts#L10-L20](./src/foo.ts#L10-L20),",
        "[packages/shared/src/foo.ts](../packages/shared/src/foo.ts),",
        "[`dir/file.ts:10-20`](/repo/dir/file.ts:10),",
        "[see the docs](/abs/path/README.md),",
        "[docs](/abs/path/README.md),",
        "[before/after](/abs/path/diff.png),",
        "and [src/remote.ts:9](https://example.com/src/remote.ts).",
      ].join(" ");

      act(() => {
        root.render(<MarkdownContent markdown={markdown} projectRoot="/repo" />);
      });

      const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]"));
      const byHref = (href: string) => anchors.find((a) => a.getAttribute("href") === href);

      const fullPathPill = byHref("/repo/apps/cockpit/src/components/Timeline.tsx:42");
      expect(fullPathPill?.classList.contains("cockpit-path-pill")).toBe(true);
      expect(fullPathPill?.textContent).toBe("apps/cockpit/src/components/Timeline.tsx:42");
      expect(fullPathPill?.querySelector(".cockpit-path-dir")?.textContent).toBe(
        "apps/cockpit/src/components/",
      );
      expect(fullPathPill?.querySelector(".cockpit-path-file")?.textContent).toBe("Timeline.tsx");
      expect(fullPathPill?.querySelector(".cockpit-path-line")?.textContent).toBe(":42");

      const rangePill = byHref("file:///repo/apps/cockpit/src/components/Timeline.tsx#L42-L58");
      expect(rangePill?.classList.contains("cockpit-path-pill")).toBe(true);
      expect(rangePill?.textContent).toBe("Timeline.tsx:42-58");
      expect(rangePill?.querySelector(".cockpit-path-dir")).toBeNull();
      expect(rangePill?.querySelector(".cockpit-path-file")?.textContent).toBe("Timeline.tsx");
      expect(rangePill?.querySelector(".cockpit-path-line")?.textContent).toBe(":42-58");

      const hashLinePill = byHref("./src/foo.ts#L10-L20");
      expect(hashLinePill?.classList.contains("cockpit-path-pill")).toBe(true);
      expect(hashLinePill?.textContent).toBe("src/foo.ts#L10-L20");
      expect(hashLinePill?.querySelector(".cockpit-path-dir")?.textContent).toBe("src/");
      expect(hashLinePill?.querySelector(".cockpit-path-file")?.textContent).toBe("foo.ts");
      expect(hashLinePill?.querySelector(".cockpit-path-line")?.textContent).toBe("#L10-L20");

      const plainFilePill = byHref("../packages/shared/src/foo.ts");
      expect(plainFilePill?.classList.contains("cockpit-path-pill")).toBe(true);
      expect(plainFilePill?.textContent).toBe("packages/shared/src/foo.ts");
      expect(plainFilePill?.querySelector(".cockpit-path-dir")?.textContent).toBe(
        "packages/shared/src/",
      );
      expect(plainFilePill?.querySelector(".cockpit-path-file")?.textContent).toBe("foo.ts");
      expect(plainFilePill?.querySelector(".cockpit-path-line")).toBeNull();

      const codeWrappedPill = byHref("/repo/dir/file.ts:10");
      expect(codeWrappedPill?.classList.contains("cockpit-path-pill")).toBe(true);
      expect(codeWrappedPill?.querySelector("code")).toBeNull();
      expect(codeWrappedPill?.textContent).toBe("dir/file.ts:10-20");
      expect(codeWrappedPill?.querySelector(".cockpit-path-dir")?.textContent).toBe("dir/");
      expect(codeWrappedPill?.querySelector(".cockpit-path-file")?.textContent).toBe("file.ts");
      expect(codeWrappedPill?.querySelector(".cockpit-path-line")?.textContent).toBe(":10-20");

      // Clicking a nested pill span still opens the target path and line via openInEditor.
      const lineBadge = fullPathPill?.querySelector<HTMLSpanElement>(".cockpit-path-line");
      expect(lineBadge).not.toBeNull();
      act(() => {
        lineBadge!.click();
      });
      expect(openInEditor).toHaveBeenCalledTimes(1);
      expect(openInEditor).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo/apps/cockpit/src/components/Timeline.tsx",
          position: { line: 42 },
          projectRoot: "/repo",
        }),
      );

      // Descriptive prose-labeled local links and external links stay unmangled.
      const proseDocsLink = anchors.find(
        (a) => a.getAttribute("href") === "/abs/path/README.md" && a.textContent === "see the docs",
      );
      expect(proseDocsLink).toBeDefined();
      expect(proseDocsLink?.classList.contains("cockpit-path-pill")).toBe(false);
      expect(proseDocsLink?.querySelector(".cockpit-path-file")).toBeNull();

      const singleWordLink = anchors.find(
        (a) => a.getAttribute("href") === "/abs/path/README.md" && a.textContent === "docs",
      );
      expect(singleWordLink).toBeDefined();
      expect(singleWordLink?.classList.contains("cockpit-path-pill")).toBe(false);

      const slashPhraseLink = byHref("/abs/path/diff.png");
      expect(slashPhraseLink?.textContent).toBe("before/after");
      expect(slashPhraseLink?.classList.contains("cockpit-path-pill")).toBe(false);

      const remoteLink = byHref("https://example.com/src/remote.ts");
      expect(remoteLink?.textContent).toBe("src/remote.ts:9");
      expect(remoteLink?.classList.contains("cockpit-path-pill")).toBe(false);

      // Prose-labeled local link still opens in editor when clicked.
      act(() => {
        proseDocsLink!.click();
      });
      expect(openInEditor).toHaveBeenCalledTimes(2);
      expect(openInEditor).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cwd: "/abs/path/README.md",
          projectRoot: "/repo",
        }),
      );
    } finally {
      useCockpitStore.setState({ openInEditor: previousOpenInEditor });
    }
  });
});

describe("MermaidDiagram in MarkdownContent", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  it("MermaidDiagram renders lazy sanitized SVG in MarkdownContent and toggles Source cleanly", async () => {
    const markdown = ["```mermaid", "flowchart LR", "  A[Orchestrator] --> B[Fleet]", "```"].join(
      "\n",
    );

    act(() => {
      root.render(<MarkdownContent markdown={markdown} />);
    });

    await act(async () => {
      await loadWordsMarkdown();
      const pele = await import("pele/lazy");
      await pele.load("flowchart");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    expect(container.textContent).toContain("mermaid");
    const diagramHost = container.querySelector<HTMLDivElement>('[data-mermaid-diagram="true"]');
    expect(diagramHost).not.toBeNull();
    const svg = diagramHost?.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(diagramHost?.querySelector("script")).toBeNull();
    expect(diagramHost?.querySelector("a")).toBeNull();

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show Mermaid source"]',
    );
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn!.click();
    });
    expect(container.textContent).toContain("flowchart LR");
    expect(container.textContent).toContain("A[Orchestrator] --> B[Fleet]");

    // Standalone MermaidDiagram handles parse failures gracefully without throwing.
    act(() => {
      root.render(<MermaidDiagram source="unknownDiagramType %%%" />);
    });
    await act(async () => {
      await import("pele/lazy");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Mermaid render failed",
    );
    expect(container.textContent).toContain("unknownDiagramType %%%");
  });
});

import { Check, Copy, WrapText } from "lucide-react";
import { Suspense, lazy, memo, useEffect, useMemo, useState, type MouseEvent } from "react";

import { loadHighlightsEngine } from "../markdown/highlightBridge.ts";
import { escapeHtmlText, sanitizeMarkdownHtml } from "../markdown/sanitizeHtml.ts";
import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import {
  parseMarkdownLinkTarget,
  resolvePreferredEditor,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

const MermaidDiagram = lazy(() =>
  import("./MermaidDiagram.tsx").then((mod) => ({ default: mod.MermaidDiagram })),
);

export interface MarkdownContentProps {
  readonly markdown: string;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
}

export type MarkdownSegment =
  | { readonly key: string; readonly kind: "html"; readonly html: string }
  | {
      readonly key: string;
      readonly kind: "code";
      readonly code: string;
      readonly language: string;
    };

function wrapSanitizedTables(safeHtml: string): string {
  if (typeof globalThis.DOMParser === "undefined" || !/<table\b/i.test(safeHtml)) {
    return safeHtml;
  }
  const parser = new globalThis.DOMParser();
  const doc = parser.parseFromString(`<div>${safeHtml}</div>`, "text/html");
  const wrapper = doc.body.firstElementChild;
  if (!wrapper) {
    return safeHtml;
  }
  const tables = Array.from(wrapper.querySelectorAll("table"));
  if (tables.length === 0) {
    return safeHtml;
  }
  for (const table of tables) {
    const parent = table.parentElement;
    if (!parent) continue;
    if (parent.classList.contains("md-table-scroll")) continue;
    if (parent.closest("table") !== null) continue;
    const scrollBox = doc.createElement("div");
    scrollBox.setAttribute("class", "md-table-scroll");
    parent.insertBefore(scrollBox, table);
    scrollBox.appendChild(table);
  }
  return wrapper.innerHTML;
}

export function splitSanitizedHtmlSegments(sanitizedHtml: string): ReadonlyArray<MarkdownSegment> {
  if (typeof globalThis.DOMParser === "undefined") {
    return [{ key: "html-0", kind: "html", html: sanitizedHtml }];
  }
  if (!sanitizedHtml.includes("<pre")) {
    return [{ key: "html-0", kind: "html", html: wrapSanitizedTables(sanitizedHtml) }];
  }
  const parser = new globalThis.DOMParser();
  const doc = parser.parseFromString(`<div>${sanitizedHtml}</div>`, "text/html");
  const wrapper = doc.body.firstElementChild;
  if (!wrapper) {
    return [{ key: "html-0", kind: "html", html: wrapSanitizedTables(sanitizedHtml) }];
  }

  const segments: MarkdownSegment[] = [];
  let htmlBuffer = "";
  let segmentIndex = 0;

  const flushHtml = () => {
    if (htmlBuffer.length === 0) return;
    // Re-sanitize each reassembled HTML slice as defense-in-depth against parser differentials.
    const safeSlice = sanitizeMarkdownHtml(htmlBuffer);
    if (safeSlice.length > 0) {
      segments.push({
        key: `html-${segmentIndex++}`,
        kind: "html",
        html: wrapSanitizedTables(safeSlice),
      });
    }
    htmlBuffer = "";
  };

  for (const node of Array.from(wrapper.childNodes)) {
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.tagName.toLowerCase() === "pre") {
        const codeEl = el.querySelector("code");
        const codeText = codeEl?.textContent ?? el.textContent ?? "";
        const classAttr = codeEl?.getAttribute("class") ?? el.getAttribute("class") ?? "";
        const langAttr = codeEl?.getAttribute("data-lang") ?? el.getAttribute("data-lang") ?? "";
        const langMatch = /language-([a-z0-9_+#.-]+)/i.exec(classAttr);
        const language = (langAttr || langMatch?.[1] || "plain").toLowerCase();
        flushHtml();
        segments.push({
          key: `code-${segmentIndex++}-${language}`,
          kind: "code",
          code: codeText,
          language,
        });
        continue;
      }
      htmlBuffer += el.outerHTML;
    } else if (node.nodeType === 3) {
      // Text nodes hold decoded entities; re-escape before buffering into HTML.
      htmlBuffer += escapeHtmlText(node.textContent ?? "");
    }
  }
  flushHtml();
  return segments.length > 0
    ? segments
    : [{ key: "html-0", kind: "html", html: wrapSanitizedTables(sanitizedHtml) }];
}

const HighlightedCodeBlock = memo(function HighlightedCodeBlock({
  code,
  language,
}: {
  readonly code: string;
  readonly language: string;
}) {
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asynchronously loads the WASM syntax highlighter for fenced code blocks
  useEffect(() => {
    let cancelled = false;
    void loadHighlightsEngine()
      .then((engine) => {
        if (cancelled) return;
        const raw = engine.highlightCodeToHtml(code, language);
        setHighlightedHtml(sanitizeMarkdownHtml(raw));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [code, language]);

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-code)]">
      <div className="flex items-center justify-between px-3 pt-2 pb-1 text-[11px] text-[var(--ink-muted)]">
        <span className="font-mono">{language}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setWrapped((prev) => !prev)}
            aria-label="Toggle line wrap"
            aria-pressed={wrapped}
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              wrapped
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy code"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>
      {highlightedHtml !== null ? (
        <div
          className={`overflow-x-auto px-3.5 pt-1 pb-2.5 font-mono text-[12.5px] leading-relaxed [&_pre]:m-0 [&_pre]:border-0 [&_pre]:bg-transparent [&_pre]:p-0 ${
            wrapped
              ? "whitespace-pre-wrap break-words [&_code]:whitespace-pre-wrap [&_code]:break-words [&_pre]:whitespace-pre-wrap [&_pre]:break-words"
              : "whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
          }`}
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <pre
          className={`m-0 overflow-x-auto border-0 bg-transparent px-3.5 pt-1 pb-2.5 font-mono text-[12.5px] leading-relaxed text-[var(--ink-primary)] ${
            wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
          }`}
        >
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
});

export const MarkdownContent = memo(function MarkdownContent({
  markdown,
  projectRoot,
  onOpenImage,
}: MarkdownContentProps) {
  const selectThread = useCockpitStore((state) => state.selectThread);
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);

  const [sanitizedHtml, setSanitizedHtml] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the lazy @pierre/words WASM markdown renderer off the initial bundle
  useEffect(() => {
    let cancelled = false;
    void loadWordsMarkdown()
      .then((engine) => {
        if (cancelled) return;
        const rendered = engine.renderHtml(markdown);
        setSanitizedHtml(sanitizeMarkdownHtml(rendered));
      })
      .catch(() => {
        if (cancelled) return;
        setSanitizedHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [markdown]);

  const segments = useMemo(
    () => (sanitizedHtml !== null ? splitSanitizedHtmlSegments(sanitizedHtml) : null),
    [sanitizedHtml],
  );

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;

    const imageEl = target.closest("img");
    if (imageEl && onOpenImage && !imageEl.closest("a[href]")) {
      const src = imageEl.getAttribute("src");
      if (src) {
        onOpenImage([{ src, name: imageEl.getAttribute("alt") || "Image" }], 0);
      }
      return;
    }

    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return;

    const parsed = parseMarkdownLinkTarget(rawHref, projectRoot);
    if (parsed.kind === "ignore") {
      const trimmedHref = rawHref.trim();
      if (!trimmedHref.startsWith("#") && !/^mailto:/i.test(trimmedHref)) {
        event.preventDefault();
      }
      return;
    }
    event.preventDefault();

    if (parsed.kind === "thread") {
      selectThread(parsed.threadId);
      return;
    }
    if (parsed.kind === "editor") {
      const editor = resolvePreferredEditor(availableEditors);
      void openInEditor({
        editor,
        cwd: parsed.path,
        ...(parsed.line !== undefined || parsed.column !== undefined
          ? {
              position: {
                ...(parsed.line === undefined ? {} : { line: parsed.line }),
                ...(parsed.column === undefined ? {} : { column: parsed.column }),
              },
            }
          : {}),
        ...(projectRoot ? { projectRoot } : {}),
      }).catch(() => undefined);
      return;
    }
    void openExternal(parsed.url).catch(() => undefined);
  };

  if (segments === null) {
    return (
      <div className="cockpit-prose whitespace-pre-wrap text-[var(--ink-primary)]">{markdown}</div>
    );
  }

  return (
    <div className="cockpit-prose" onClick={handleClick}>
      {segments.map((segment) =>
        segment.kind === "code" ? (
          segment.language.toLowerCase() === "mermaid" ? (
            <Suspense key={segment.key} fallback={null}>
              <MermaidDiagram source={segment.code} />
            </Suspense>
          ) : (
            <HighlightedCodeBlock
              key={segment.key}
              code={segment.code}
              language={segment.language}
            />
          )
        ) : (
          <div key={segment.key} dangerouslySetInnerHTML={{ __html: segment.html }} />
        ),
      )}
    </div>
  );
});

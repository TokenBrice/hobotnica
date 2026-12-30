import { Check, Copy, Hash, WrapText } from "lucide-react";
import {
  Suspense,
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
  type TdHTMLAttributes,
} from "react";
import { copyWithFeedback, useCopyFeedback, useTimedFeedback } from "./useTimedFeedback.ts";
import { useLanguage, useT, type Translator } from "../i18n/index.ts";

import {
  sanitizeHtmlFailClosed,
  splitHighlightedCodeLines,
  useHighlightsEngine,
} from "../markdown/highlightedCode.ts";
import { hasOpenTrailingFence, splitMarkdownBlocks } from "../markdown/markdownBlocks.ts";
import { createMarkdownSegmentCache } from "../markdown/markdownSegmentCache.ts";
import {
  escapeHtmlText,
  getCachedMarkdownSanitizer,
  type LocalMarkdownMedia,
} from "../markdown/sanitizeBridge.ts";
import {
  getCachedWordsMarkdown,
  loadWordsMarkdown,
  type WordsMarkdownEngine,
} from "../markdown/wordsBridge.ts";
import {
  parseMarkdownLinkTarget,
  resolvePreferredEditor,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import "../styles/prose.css";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

const MermaidDiagram = retryableLazy(() =>
  import("./MermaidDiagram.tsx").then((mod) => ({ default: mod.MermaidDiagram })),
);

const STREAM_RENDER_INTERVAL_MS = 80;
const STREAM_COALESCE_THRESHOLD = 256;
const CODE_LINE_COUNT_THRESHOLD = 12;
const CODE_FOLD_THRESHOLD = 40;
const CODE_FOLD_PREVIEW_LINES = 28;
const MAX_HIGHLIGHT_CHARS = 50 * 1024;
const MAX_FILE_PILL_LABEL_LENGTH = 512;
const MAX_EXPANDED_CODE_BLOCKS = 256;
const codeBlockTextRegistry = new WeakMap<Element, string>();
const expandedCodeBlocks = new Set<string>();
const cacheMarkdownSegments = createMarkdownSegmentCache();

useCockpitStore.subscribe((state, previous) => {
  if (state.session !== previous.session || state.authStatus !== previous.authStatus) {
    cacheMarkdownSegments.clear();
    expandedCodeBlocks.clear();
  }
});

function rememberCodeBlockExpansion(key: string, expanded: boolean): void {
  if (expanded) {
    expandedCodeBlocks.delete(key);
    expandedCodeBlocks.add(key);
    if (expandedCodeBlocks.size > MAX_EXPANDED_CODE_BLOCKS) {
      const oldest = expandedCodeBlocks.values().next().value;
      if (oldest !== undefined) expandedCodeBlocks.delete(oldest);
    }
  } else {
    expandedCodeBlocks.delete(key);
  }
}
let wordsPrefetchStarted = false;
let cancelWordsPrefetch: (() => void) | undefined;
let wordsPrefetchUsers = 0;

export function resetMarkdownContentStateForTest(): void {
  cacheMarkdownSegments.clear();
  expandedCodeBlocks.clear();
  const cancel = cancelWordsPrefetch;
  cancelWordsPrefetch = undefined;
  wordsPrefetchUsers = 0;
  wordsPrefetchStarted = false;
  if (cancel !== undefined) {
    try {
      cancel();
    } catch {
      // The test may have restored the idle-callback globals before the reset hook runs.
    }
  }
}

export function scheduleWordsMarkdownPrefetch() {
  if (wordsPrefetchStarted || getCachedWordsMarkdown() !== null) return;
  wordsPrefetchUsers += 1;
  if (cancelWordsPrefetch === undefined) {
    const prefetch = () => {
      wordsPrefetchStarted = true;
      cancelWordsPrefetch = undefined;
      if (getCachedWordsMarkdown() === null) {
        void loadWordsMarkdown().catch(() => {
          wordsPrefetchStarted = false;
        });
      }
    };
    if (
      typeof window.requestIdleCallback === "function" &&
      typeof window.cancelIdleCallback === "function"
    ) {
      const id = window.requestIdleCallback(prefetch);
      cancelWordsPrefetch = () => window.cancelIdleCallback(id);
    } else {
      const id = window.setTimeout(prefetch, 0);
      cancelWordsPrefetch = () => window.clearTimeout(id);
    }
  }
  return () => {
    wordsPrefetchUsers -= 1;
    if (wordsPrefetchUsers === 0) {
      cancelWordsPrefetch?.();
      cancelWordsPrefetch = undefined;
    }
  };
}

export function getCodeBlockSourceText(element: Element | null): string | null {
  if (element === null) return null;
  return codeBlockTextRegistry.get(element) ?? null;
}

export interface MarkdownContentProps {
  readonly markdown: string;
  readonly nestDepth?: number;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly allowLocalMedia?: boolean | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly compact?: boolean | undefined;
  readonly streaming?: boolean | undefined;
  readonly caretColorVar?: string | undefined;
  readonly className?: string | undefined;
}

type MarkdownContainerTag =
  | "ul"
  | "ol"
  | "li"
  | "blockquote"
  | "table"
  | "thead"
  | "tbody"
  | "tr"
  | "th"
  | "td"
  | "details"
  | "summary"
  | "div"
  | "p"
  | "span"
  | "a"
  | "em"
  | "strong"
  | "del"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6";

export type MarkdownSegment =
  | { readonly key: string; readonly kind: "html"; readonly html: string }
  | {
      readonly key: string;
      readonly kind: "table";
      readonly html: string;
      readonly children?: ReadonlyArray<MarkdownSegment>;
    }
  | ({ readonly key: string; readonly kind: "local-media" } & LocalMarkdownMedia)
  | {
      readonly key: string;
      readonly kind: "code";
      readonly code: string;
      readonly language: string;
    }
  | {
      readonly key: string;
      readonly kind: "checkbox";
      readonly checked: boolean;
    }
  | {
      readonly key: string;
      readonly kind: "container";
      readonly tag: MarkdownContainerTag;
      readonly start?: number | undefined;
      readonly open?: boolean | undefined;
      readonly href?: string | undefined;
      readonly target?: string | undefined;
      readonly rel?: string | undefined;
      readonly cell?: Pick<TdHTMLAttributes<HTMLTableCellElement>, "colSpan" | "rowSpan"> & {
        readonly align?: "left" | "center" | "right" | undefined;
      };
      readonly children: ReadonlyArray<MarkdownSegment>;
    };

const CONTAINER_TAGS = new Set<MarkdownContainerTag>([
  "ul",
  "ol",
  "li",
  "blockquote",
  "details",
  "summary",
  "div",
]);

const TABLE_TAGS = new Set<MarkdownContainerTag>(["table", "thead", "tbody", "tr", "th", "td"]);

const INLINE_MEDIA_CONTAINERS = new Set<MarkdownContainerTag>([
  "p",
  "span",
  "td",
  "th",
  "summary",
  "a",
  "em",
  "strong",
  "del",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

interface MediaNodes {
  readonly entries: WeakMap<Element, LocalMarkdownMedia>;
  readonly ancestors: WeakSet<Element>;
}

const LOCAL_FILE_HREF_PATTERN = /^(?:file:\/\/\/|\/(?![/\\])|\.\/|\.\.\/)/i;
const PATH_LINE_SUFFIX_PATTERN =
  /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const PATH_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9._@+~[\]-]+$/u;
const FILE_EXTENSION_CHARS_PATTERN = /^[a-z0-9_-]+$/i;

function hasFileExtension(file: string): boolean {
  if (file.includes("/")) return false;
  const dot = file.lastIndexOf(".");
  if (dot <= 0 || dot === file.length - 1) return false;
  const ext = file.slice(dot + 1);
  return FILE_EXTENSION_CHARS_PATTERN.test(ext) && /[a-z]/i.test(ext);
}

interface ParsedFilePillLabel {
  readonly dir: string;
  readonly file: string;
  readonly line: string;
}

function extractHrefBasename(href: string): string {
  const withoutFragment =
    href
      .trim()
      .replace(/^file:\/\//i, "")
      .split("#")[0]
      ?.split("?")[0]
      ?.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/u, "") ?? "";
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    decoded = withoutFragment;
  }
  return decoded.split("/").at(-1) ?? "";
}

function parseLocalFilePillLabel(label: string, href: string): ParsedFilePillLabel | null {
  if (label.length === 0 || label.length > MAX_FILE_PILL_LABEL_LENGTH) return null;
  if (!LOCAL_FILE_HREF_PATTERN.test(href.trim())) return null;
  if (/\s/u.test(label) || PATH_SCHEME_PATTERN.test(label)) {
    return null;
  }

  const lineMatch = PATH_LINE_SUFFIX_PATTERN.exec(label);
  const line = lineMatch?.[0] ?? "";
  const pathPart = line.length > 0 ? label.slice(0, -line.length) : label;
  if (pathPart.length === 0 || pathPart.endsWith("/")) return null;

  const lastSlash = pathPart.lastIndexOf("/");
  const dir = lastSlash >= 0 ? pathPart.slice(0, lastSlash + 1) : "";
  const file = lastSlash >= 0 ? pathPart.slice(lastSlash + 1) : pathPart;
  if (
    file.length === 0 ||
    file === "." ||
    file === ".." ||
    !PATH_SEGMENT_PATTERN.test(file) ||
    !/[a-z0-9]/i.test(file)
  ) {
    return null;
  }

  const hasExtension = hasFileExtension(file);
  const hasLine = line.length > 0;
  const hasExplicitPathPrefix =
    dir.startsWith("/") || dir.startsWith("./") || dir.startsWith("../");
  const hasMultipleSlashes = lastSlash >= 0 && pathPart.indexOf("/") !== lastSlash;
  const matchesHrefBasename = extractHrefBasename(href) === file;
  const isDotfile = file.startsWith(".") && file.length > 1 && matchesHrefBasename;

  if (
    !hasLine &&
    !hasExtension &&
    !hasExplicitPathPrefix &&
    !hasMultipleSlashes &&
    !isDotfile &&
    !(dir.length > 0 && matchesHrefBasename)
  ) {
    return null;
  }

  return { dir, file, line };
}

function extractLinkPillLabel(anchor: Element): string | null {
  if (anchor.closest("pre") !== null) return null;
  const children = Array.from(anchor.childNodes);
  if (children.length === 0) return null;
  if (children.every((node) => node.nodeType === 3)) {
    return anchor.textContent ?? "";
  }
  const meaningful = children.filter(
    (node) => node.nodeType !== 3 || (node.textContent ?? "").length > 0,
  );
  if (
    meaningful.length === 1 &&
    meaningful[0]?.nodeType === 1 &&
    (meaningful[0] as Element).tagName.toLowerCase() === "code" &&
    Array.from(meaningful[0].childNodes).every((node) => node.nodeType === 3)
  ) {
    return meaningful[0].textContent ?? "";
  }
  return null;
}

function enhanceSanitizedHtml(safeHtml: string, wrapTables = true): string {
  const hasTable = wrapTables && /<table\b/i.test(safeHtml);
  const hasLink = /<a\b/i.test(safeHtml);
  if (typeof globalThis.DOMParser === "undefined" || (!hasTable && !hasLink)) {
    return safeHtml;
  }
  const parser = new globalThis.DOMParser();
  const doc = parser.parseFromString(`<div>${safeHtml}</div>`, "text/html");
  const wrapper = doc.body.firstElementChild;
  if (!wrapper) {
    return safeHtml;
  }
  let mutated = false;

  if (hasTable) {
    for (const table of Array.from(wrapper.querySelectorAll("table"))) {
      const parent = table.parentElement;
      if (!parent) continue;
      if (parent.classList.contains("md-table-scroll")) continue;
      if (parent.closest("table") !== null) continue;
      const scrollBox = doc.createElement("div");
      scrollBox.setAttribute("class", "md-table-scroll");
      parent.insertBefore(scrollBox, table);
      scrollBox.appendChild(table);
      mutated = true;
    }
  }

  if (hasLink) {
    for (const anchor of Array.from(wrapper.querySelectorAll("a[href]"))) {
      if (anchor.classList.contains("cockpit-path-pill")) continue;
      const href = anchor.getAttribute("href") ?? "";
      const label = extractLinkPillLabel(anchor);
      if (label === null) continue;
      const parsed = parseLocalFilePillLabel(label, href);
      if (parsed === null) continue;

      anchor.classList.add("cockpit-path-pill");
      anchor.textContent = "";
      if (parsed.dir.length > 0) {
        const dirSpan = doc.createElement("span");
        dirSpan.setAttribute("class", "cockpit-path-dir");
        dirSpan.textContent = parsed.dir;
        anchor.appendChild(dirSpan);
      }
      const fileSpan = doc.createElement("span");
      fileSpan.setAttribute("class", "cockpit-path-file");
      fileSpan.textContent = parsed.file;
      anchor.appendChild(fileSpan);
      if (parsed.line.length > 0) {
        const lineSpan = doc.createElement("span");
        lineSpan.setAttribute("class", "cockpit-path-line");
        lineSpan.textContent = parsed.line;
        anchor.appendChild(lineSpan);
      }
      mutated = true;
    }
  }

  return mutated ? wrapper.innerHTML : safeHtml;
}

function extractPreSegment(
  el: Element,
  key: string,
): Extract<MarkdownSegment, { readonly kind: "code" }> {
  const codeEl = el.querySelector("code");
  const codeText = codeEl?.textContent ?? el.textContent ?? "";
  const classAttr = codeEl?.getAttribute("class") ?? el.getAttribute("class") ?? "";
  const langAttr = codeEl?.getAttribute("data-lang") ?? el.getAttribute("data-lang") ?? "";
  const langMatch = /language-([a-z0-9_+#.-]+)/i.exec(classAttr);
  const language = (langAttr || langMatch?.[1] || "plain").toLowerCase();
  return {
    key,
    kind: "code",
    code: codeText,
    language,
  };
}

function resanitizeSliceForParent(rawHtml: string, parentTag: string): string {
  // Re-sanitize each reassembled HTML slice as defense-in-depth against parser differentials.
  if (parentTag === "li" && typeof globalThis.DOMParser !== "undefined") {
    const safeWrapped = sanitizeHtmlFailClosed(`<ul><li>${rawHtml}</li></ul>`);
    const doc = new globalThis.DOMParser().parseFromString(safeWrapped, "text/html");
    const liInner = doc.body.querySelector("li")?.innerHTML ?? "";
    return enhanceSanitizedHtml(liInner);
  }
  const safeSlice = sanitizeHtmlFailClosed(rawHtml);
  return safeSlice.length > 0 ? enhanceSanitizedHtml(safeSlice) : "";
}

function extractSegmentsFromParent(
  parent: Element,
  parentTag: MarkdownContainerTag,
  keyPrefix: string,
  media?: MediaNodes,
): ReadonlyArray<MarkdownSegment> {
  const segments: MarkdownSegment[] = [];
  let htmlBuffer = "";
  let segmentIndex = 0;

  const flushHtml = () => {
    if (htmlBuffer.length === 0) return;
    if (
      (parentTag === "ul" ||
        parentTag === "ol" ||
        parentTag === "details" ||
        TABLE_TAGS.has(parentTag)) &&
      htmlBuffer.trim().length === 0
    ) {
      htmlBuffer = "";
      return;
    }
    const safeSlice = resanitizeSliceForParent(htmlBuffer, parentTag);
    if (safeSlice.length > 0) {
      segments.push({
        key: `${keyPrefix}-html-${segmentIndex++}`,
        kind: "html",
        html: safeSlice,
      });
    }
    htmlBuffer = "";
  };

  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      const local = media?.entries.get(el);
      if (local) {
        flushHtml();
        segments.push({
          key: `${keyPrefix}-media-${segmentIndex++}`,
          kind: "local-media",
          ...local,
        });
        continue;
      }
      const containsMedia = media?.ancestors.has(el) ?? false;

      if (tag === "table" && parentTag === "div" && !parent.closest("table")) {
        flushHtml();
        const key = `${keyPrefix}-table-${segmentIndex++}`;
        segments.push({
          key,
          kind: "table",
          html: sanitizeHtmlFailClosed(el.outerHTML),
          ...(containsMedia || el.querySelector("pre, details")
            ? { children: extractSegmentsFromParent(el, "table", key, media) }
            : {}),
        });
        continue;
      }

      if (tag === "pre") {
        flushHtml();
        const codeSeg = extractPreSegment(el, `${keyPrefix}-code-${segmentIndex++}`);
        segments.push({
          ...codeSeg,
          key: `${codeSeg.key}-${codeSeg.language}`,
        });
        continue;
      }

      if (
        tag === "input" &&
        parentTag === "li" &&
        (el.getAttribute("type") ?? "").trim().toLowerCase() === "checkbox"
      ) {
        flushHtml();
        segments.push({
          key: `${keyPrefix}-checkbox-${segmentIndex++}`,
          kind: "checkbox",
          checked: el.hasAttribute("checked"),
        });
        continue;
      }

      if ((parentTag === "ul" || parentTag === "ol") && tag === "li") {
        flushHtml();
        const liKey = `${keyPrefix}-li-${segmentIndex++}`;
        if (containsMedia || el.querySelector("pre, details") !== null) {
          segments.push({
            key: liKey,
            kind: "container",
            tag: "li",
            children: extractSegmentsFromParent(el, "li", liKey, media),
          });
        } else {
          const safeInner = resanitizeSliceForParent(el.innerHTML, "li");
          segments.push({
            key: liKey,
            kind: "container",
            tag: "li",
            children:
              safeInner.length > 0
                ? [{ key: `${liKey}-html-0`, kind: "html", html: safeInner }]
                : [],
          });
        }
        continue;
      }

      if (parentTag === "details" && tag === "summary") {
        flushHtml();
        const summaryKey = `${keyPrefix}-summary-${segmentIndex++}`;
        if (containsMedia || el.querySelector("pre, details") !== null) {
          segments.push({
            key: summaryKey,
            kind: "container",
            tag: "summary",
            children: extractSegmentsFromParent(el, "summary", summaryKey, media),
          });
        } else {
          const safeInner = resanitizeSliceForParent(el.innerHTML, "summary");
          segments.push({
            key: summaryKey,
            kind: "container",
            tag: "summary",
            children:
              safeInner.length > 0
                ? [{ key: `${summaryKey}-html-0`, kind: "html", html: safeInner }]
                : [],
          });
        }
        continue;
      }

      const candidate = tag as MarkdownContainerTag;
      const tableTag = TABLE_TAGS.has(candidate);
      if (
        containsMedia ||
        tag === "details" ||
        el.querySelector("pre, details") !== null ||
        (tableTag && TABLE_TAGS.has(parentTag))
      ) {
        flushHtml();
        const resolvedTag =
          tableTag ||
          CONTAINER_TAGS.has(candidate) ||
          (containsMedia && INLINE_MEDIA_CONTAINERS.has(candidate))
            ? candidate
            : "div";
        const containerKey = `${keyPrefix}-${resolvedTag}-${segmentIndex++}`;
        const startAttr = resolvedTag === "ol" ? el.getAttribute("start") : null;
        const parsedStart =
          startAttr !== null && /^-?\d+$/u.test(startAttr.trim())
            ? Number.parseInt(startAttr.trim(), 10)
            : undefined;
        const isOpen = resolvedTag === "details" ? el.hasAttribute("open") : undefined;
        const cell =
          resolvedTag === "th" || resolvedTag === "td" ? (el as HTMLTableCellElement) : null;
        const align = cell?.getAttribute("align");

        segments.push({
          key: containerKey,
          kind: "container",
          tag: resolvedTag,
          ...(parsedStart !== undefined ? { start: parsedStart } : {}),
          ...(isOpen !== undefined ? { open: isOpen } : {}),
          ...(resolvedTag === "a"
            ? {
                href: el.getAttribute("href") ?? undefined,
                target: el.getAttribute("target") || undefined,
                rel: el.getAttribute("rel") || undefined,
              }
            : {}),
          ...(cell
            ? {
                cell: {
                  align:
                    align === "left" || align === "center" || align === "right" ? align : undefined,
                  colSpan: cell.hasAttribute("colspan") ? cell.colSpan : undefined,
                  rowSpan: cell.hasAttribute("rowspan") ? cell.rowSpan : undefined,
                },
              }
            : {}),
          children: extractSegmentsFromParent(el, resolvedTag, containerKey, media),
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
  return segments;
}

export function splitSanitizedHtmlSegments(sanitizedHtml: string): ReadonlyArray<MarkdownSegment> {
  if (typeof globalThis.DOMParser === "undefined") {
    return [{ key: "html-0", kind: "html", html: sanitizedHtml }];
  }
  if (!/<(?:pre|table|details)\b/iu.test(sanitizedHtml)) {
    return [{ key: "html-0", kind: "html", html: enhanceSanitizedHtml(sanitizedHtml) }];
  }
  const parser = new globalThis.DOMParser();
  const doc = parser.parseFromString(`<div>${sanitizedHtml}</div>`, "text/html");
  const wrapper = doc.body.firstElementChild;
  if (!wrapper) {
    return [{ key: "html-0", kind: "html", html: enhanceSanitizedHtml(sanitizedHtml) }];
  }

  const hasNestedPre = Array.from(wrapper.querySelectorAll("pre")).some(
    (preEl) => preEl.parentElement !== wrapper,
  );
  if (hasNestedPre || wrapper.querySelector(":scope > table") || wrapper.querySelector("details")) {
    const nestedSegments = extractSegmentsFromParent(wrapper, "div", "seg");
    return nestedSegments.length > 0
      ? nestedSegments
      : [{ key: "html-0", kind: "html", html: enhanceSanitizedHtml(sanitizedHtml) }];
  }

  const segments: MarkdownSegment[] = [];
  let htmlBuffer = "";
  let segmentIndex = 0;

  const flushHtml = () => {
    if (htmlBuffer.length === 0) return;
    // Re-sanitize each reassembled HTML slice as defense-in-depth against parser differentials.
    const safeSlice = sanitizeHtmlFailClosed(htmlBuffer);
    if (safeSlice.length > 0) {
      segments.push({
        key: `html-${segmentIndex++}`,
        kind: "html",
        html: enhanceSanitizedHtml(safeSlice),
      });
    }
    htmlBuffer = "";
  };

  for (const node of Array.from(wrapper.childNodes)) {
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.tagName.toLowerCase() === "pre") {
        flushHtml();
        const codeSeg = extractPreSegment(el, `code-${segmentIndex++}`);
        segments.push({
          ...codeSeg,
          key: `${codeSeg.key}-${codeSeg.language}`,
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
    : [{ key: "html-0", kind: "html", html: enhanceSanitizedHtml(sanitizedHtml) }];
}

function parseMarkdownSegments(rawHtml: string, allowLocalMedia: boolean) {
  const sanitize = getCachedMarkdownSanitizer();
  if (!sanitize || !allowLocalMedia || !/<img\b/i.test(rawHtml)) {
    return splitSanitizedHtmlSegments(sanitizeHtmlFailClosed(rawHtml));
  }
  const entries = new WeakMap<Element, LocalMarkdownMedia>();
  const fragment = sanitize(rawHtml, entries);
  if (typeof fragment === "string") return splitSanitizedHtmlSegments(fragment);
  const wrapper = fragment.ownerDocument.createElement("div");
  wrapper.append(fragment);
  const ancestors = new WeakSet<Element>();
  for (const img of wrapper.querySelectorAll("img")) {
    if (!entries.has(img)) continue;
    for (let parent = img.parentElement; parent; parent = parent.parentElement) {
      ancestors.add(parent);
    }
  }
  return ancestors.has(wrapper)
    ? extractSegmentsFromParent(wrapper, "div", "seg", { entries, ancestors })
    : splitSanitizedHtmlSegments(wrapper.innerHTML);
}

/** Parses block by block and reuses each unchanged block, so a streamed answer only re-parses its tail. */
function createBlockParser() {
  let previous: ReadonlyArray<{
    readonly source: string;
    readonly segments: ReadonlyArray<MarkdownSegment>;
  }> = [];
  let previousDeps: ReadonlyArray<unknown> = [];
  return (
    engine: WordsMarkdownEngine,
    markdown: string,
    allowLocalMedia: boolean,
    language: string,
    streaming: boolean,
  ) => {
    const deps = [engine, getCachedMarkdownSanitizer(), allowLocalMedia, language];
    const reusable = deps.every((dep, index) => dep === previousDeps[index]) ? previous : [];
    previousDeps = deps;
    const blocks = splitMarkdownBlocks(markdown);
    previous = blocks.map((source, index) => {
      const held = reusable[index];
      if (held?.source === source) return held;
      const segments = parseMarkdownSegments(engine.renderHtml(source), allowLocalMedia).map(
        (segment) => ({ ...segment, key: `${index}-${segment.key}` }),
      );
      return { source, segments };
    });
    return {
      segments: previous.flatMap((block) => block.segments),
      openTrailingFence: streaming ? hasOpenTrailingFence(blocks.at(-1) ?? "") : false,
    };
  };
}

function alignedTableText(table: HTMLTableElement): string {
  const widths: number[] = [];
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell, index) => {
      const text = cell.textContent.trim().replace(/\s+/gu, " ");
      // A single long cell should not multiply into megabytes of padding.
      widths[index] = Math.max(widths[index] ?? 0, Math.min(120, text.length));
      return text;
    }),
  );
  return rows
    .map((row) =>
      row
        .map((cell, index) => cell.padEnd(widths[index] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function MarkdownTableBlock({
  html,
  children,
}: {
  readonly html: string;
  readonly children?: ReactNode;
}) {
  const t = useT("timeline");
  const displayHtml = useMemo(() => enhanceSanitizedHtml(html, false), [html]);
  const { feedback, showFeedback } = useTimedFeedback<string>(1_500);
  const copy = async (format: "text" | "html") => {
    // Copy the sanitized source before the UI adds controls or mints signed media URLs.
    const template = document.createElement("template");
    template.innerHTML = html;
    const table = template.content.querySelector("table");
    if (!table) return;
    for (const image of table.querySelectorAll("img")) image.replaceWith(image.alt);
    const text = alignedTableText(table);
    const copied = () => showFeedback(format);
    if (format === "text") return copyWithFeedback(text, copied);
    const markup = sanitizeHtmlFailClosed(table.outerHTML);
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([markup], { type: "text/html" }),
            "text/plain": new Blob([text], { type: "text/plain" }),
          }),
        ]);
        copied();
        return;
      } catch {
        // Some WebKit versions expose write() but reject rich clipboard items.
      }
    }
    return copyWithFeedback(markup, copied);
  };
  return (
    <div className="group/table relative">
      <div className="md-table-actions text-2xs text-[var(--ink-muted)] opacity-0 transition-opacity group-hover/table:opacity-100 group-focus-within/table:opacity-100 [@media(hover:none)]:opacity-100">
        {(["text", "html"] as const).map((format) => (
          <button
            key={format}
            type="button"
            className="cursor-pointer hover:text-[var(--ink-primary)]"
            onClick={() => void copy(format)}
          >
            {feedback === format
              ? t("Copied")
              : format === "html"
                ? t("Copy HTML")
                : t("Copy text")}
          </button>
        ))}
      </div>
      {children ? (
        <div className="md-table-scroll">
          <table>{children}</table>
        </div>
      ) : (
        <div className="md-table-scroll" dangerouslySetInnerHTML={{ __html: displayHtml }} />
      )}
    </div>
  );
}

const HighlightedCodeBlock = memo(function HighlightedCodeBlock({
  code,
  language,
  streaming = false,
  deferHighlight,
  nestDepth = 0,
  persistenceKey,
}: {
  readonly code: string;
  readonly language: string;
  readonly deferHighlight: boolean;
  readonly streaming?: boolean | undefined;
  readonly nestDepth?: number;
  readonly persistenceKey?: string | undefined;
}) {
  const t = useT("timeline");
  const blockRef = useRef<HTMLDivElement | null>(null);
  const { copied, copy } = useCopyFeedback(1_600);
  const normalizedLang = language.trim().toLowerCase();
  const canPreview =
    !streaming && nestDepth === 0 && (normalizedLang === "markdown" || normalizedLang === "md");
  const [preview, setPreview] = useState(false);
  const previewing = canPreview && preview;
  const [wrappedOverride, setWrappedOverride] = useState<boolean | null>(null);
  const wrapped = wrappedOverride === true;
  const wrapAuto = wrappedOverride === null;
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [expanded, setExpanded] = useState(
    () => persistenceKey !== undefined && expandedCodeBlocks.has(persistenceKey),
  );

  const displayCode = useMemo(() => code.replace(/\n$/u, ""), [code]);
  const allLines = useMemo(() => displayCode.split("\n"), [displayCode]);
  const lineCount = allLines.length;
  const isFoldable = !previewing && !streaming && lineCount >= CODE_FOLD_THRESHOLD;
  const isFolded = isFoldable && !expanded;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers full code text for right-click "Copy code block" even when folded or line-numbered
  useEffect(() => {
    const el = blockRef.current;
    if (!el) return;
    codeBlockTextRegistry.set(el, displayCode);
    return () => {
      codeBlockTextRegistry.delete(el);
    };
  }, [displayCode]);
  const visibleLines = useMemo(
    () => (isFolded ? allLines.slice(0, CODE_FOLD_PREVIEW_LINES) : allLines),
    [allLines, isFolded],
  );
  const visibleCode = useMemo(
    () => (isFolded ? visibleLines.join("\n") : displayCode),
    [displayCode, isFolded, visibleLines],
  );
  const activeEngine = useHighlightsEngine(
    !deferHighlight && visibleCode.length <= MAX_HIGHLIGHT_CHARS,
  );

  const highlightedHtml = useMemo(() => {
    if (activeEngine === null || visibleCode.length > MAX_HIGHLIGHT_CHARS) return null;
    try {
      return sanitizeHtmlFailClosed(activeEngine.highlightCodeToHtml(visibleCode, language));
    } catch {
      return null;
    }
  }, [activeEngine, language, visibleCode]);

  const highlightedLineEntries = useMemo(() => {
    if (!showLineNumbers || highlightedHtml === null) return null;
    const slices = splitHighlightedCodeLines(highlightedHtml);
    if (slices === null) return null;
    return slices.map((html, offset) => ({ lineNumber: offset + 1, html }));
  }, [highlightedHtml, showLineNumbers]);

  const rawLineEntries = useMemo(() => {
    if (!showLineNumbers || highlightedLineEntries !== null) return null;
    return visibleLines.map((text, offset) => ({ lineNumber: offset + 1, text }));
  }, [highlightedLineEntries, showLineNumbers, visibleLines]);

  const showLangLabel =
    normalizedLang.length > 0 && normalizedLang !== "plain" && normalizedLang !== "text";
  const showLineCount = lineCount >= CODE_LINE_COUNT_THRESHOLD;
  const actionsPinned =
    previewing || copied || wrapped || showLineNumbers || (isFoldable && expanded);
  const gutterWidthClass = lineCount >= 1000 ? "w-11" : lineCount >= 100 ? "w-9" : "w-7";
  const toggleFold = () =>
    setExpanded((prev) => {
      const next = !prev;
      if (persistenceKey !== undefined) rememberCodeBlockExpansion(persistenceKey, next);
      return next;
    });

  return (
    <div
      ref={blockRef}
      data-code-block="true"
      data-code-folded={isFolded ? "true" : undefined}
      className="group/code my-2.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] shadow-[var(--edge-light)]"
    >
      <div className="cockpit-code-header flex h-7 items-center justify-between px-3 text-[11px] text-[var(--ink-muted)]">
        <span className="flex items-center gap-2 font-mono">
          {showLangLabel ? <span>{normalizedLang}</span> : null}
          {showLineCount ? (
            <span className="tabular-nums">{t("{count} lines", { count: lineCount })}</span>
          ) : null}
        </span>
        <div
          className={`flex items-center gap-1 transition-opacity ${
            actionsPinned
              ? "opacity-100"
              : "opacity-0 group-hover/code:opacity-100 group-focus-within/code:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          {canPreview ? (
            <button
              type="button"
              className="cursor-pointer px-1.5 hover:text-[var(--ink-primary)]"
              onClick={() => setPreview((value) => !value)}
            >
              {previewing ? t("Source") : t("Preview")}
            </button>
          ) : null}
          {!previewing ? (
            <>
              <button
                type="button"
                onClick={() => setShowLineNumbers((prev) => !prev)}
                aria-label={t("Toggle line numbers")}
                aria-pressed={showLineNumbers}
                className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
                  showLineNumbers
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
                }`}
              >
                <Hash className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setWrappedOverride((prev) => !(prev ?? false))}
                aria-label={t("Toggle line wrap")}
                aria-pressed={wrapped}
                className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
                  wrapped
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
                }`}
              >
                <WrapText className="h-3.5 w-3.5" />
              </button>
            </>
          ) : null}
          <button
            type="button"
            onClick={() => copy(displayCode)}
            aria-label={t("Copy code")}
            className={`inline-flex h-6 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              copied ? "px-1.5 text-[var(--status-success)]" : "w-6"
            }`}
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--status-success)]" />
                <span>{t("Copied")}</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
          {isFoldable && expanded ? (
            <button
              type="button"
              onClick={toggleFold}
              className="cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {t("Collapse")}
            </button>
          ) : null}
        </div>
      </div>

      <div className="relative overflow-hidden rounded-b-[calc(var(--radius-card)-1px)]">
        {previewing ? (
          <MarkdownContent
            markdown={displayCode}
            nestDepth={1}
            allowLocalMedia={false}
            className="border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2"
          />
        ) : showLineNumbers ? (
          <div
            className={`overflow-x-auto px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] text-[var(--ink-prose)] ${
              wrapped
                ? "whitespace-pre-wrap break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre"
                  : "whitespace-pre"
            }`}
          >
            {highlightedLineEntries !== null
              ? highlightedLineEntries.map((entry) => (
                  <div key={`hl-${entry.lineNumber}`} className="flex">
                    <span
                      aria-hidden="true"
                      className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right tabular-nums text-[var(--ink-muted)]`}
                    >
                      {entry.lineNumber}
                    </span>
                    <span
                      className="min-h-[20px] min-w-0 flex-1"
                      dangerouslySetInnerHTML={{ __html: entry.html }}
                    />
                  </div>
                ))
              : (rawLineEntries ?? []).map((entry) => (
                  <div key={`raw-${entry.lineNumber}`} className="flex">
                    <span
                      aria-hidden="true"
                      className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right tabular-nums text-[var(--ink-muted)]`}
                    >
                      {entry.lineNumber}
                    </span>
                    <span className="min-h-[20px] min-w-0 flex-1">{entry.text}</span>
                  </div>
                ))}
          </div>
        ) : highlightedHtml !== null ? (
          <div
            className={`overflow-x-auto px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] [&_pre]:m-0 [&_pre]:border-0 [&_pre]:bg-transparent [&_pre]:p-0 ${
              wrapped
                ? "whitespace-pre-wrap break-words [&_code]:whitespace-pre-wrap [&_code]:break-words [&_pre]:whitespace-pre-wrap [&_pre]:break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
                  : "whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
            }`}
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <pre
            className={`m-0 overflow-x-auto border-0 bg-transparent px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] text-[var(--ink-prose)] ${
              wrapped
                ? "whitespace-pre-wrap break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre"
                  : "whitespace-pre"
            }`}
          >
            <code>{visibleCode}</code>
          </pre>
        )}

        {isFolded ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--surface-code)] to-transparent"
          />
        ) : null}
      </div>

      {isFoldable ? (
        <button
          type="button"
          data-code-fold-toggle="true"
          onClick={toggleFold}
          className="flex w-full cursor-pointer items-center justify-center rounded-b-[calc(var(--radius-card)-1px)] border-t border-[var(--hairline-subtle)] py-1.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {expanded ? t("Collapse") : t("Show all {count} lines", { count: lineCount })}
        </button>
      ) : null}
    </div>
  );
});

function growingCodeBlock(segments: ReadonlyArray<MarkdownSegment>, openTrailingFence: boolean) {
  if (!openTrailingFence) return undefined;
  let tail = segments.findLast(hasContent);
  while (tail?.kind === "container" || tail?.kind === "table") {
    tail = tail.children?.findLast(hasContent);
  }
  return tail?.kind === "code" ? tail : undefined;

  function hasContent(segment: MarkdownSegment) {
    return segment.kind !== "html" || segment.html.trim() !== "";
  }
}

interface DetailsToggleController {
  readonly overrides: ReadonlyMap<string, boolean> | undefined;
  readonly onToggle: (key: string, open: boolean) => void;
}

function renderSegment(
  segment: MarkdownSegment,
  streaming: boolean,
  nestDepth: number,
  t: Translator,
  identity?: { readonly threadId: string; readonly messageId: string },
  codeBlockScope?: string,
  growingBlock?: MarkdownSegment,
  details?: DetailsToggleController,
  inline = false,
): ReactNode {
  if (segment.kind === "table") {
    return (
      <MarkdownTableBlock key={segment.key} html={segment.html}>
        {segment.children?.map((child) =>
          renderSegment(
            child,
            streaming,
            nestDepth,
            t,
            identity,
            codeBlockScope,
            growingBlock,
            details,
          ),
        )}
      </MarkdownTableBlock>
    );
  }
  if (segment.kind === "code") {
    return segment.language.toLowerCase() === "mermaid" ? (
      <PanelErrorBoundary key={segment.key} panelName={t("Mermaid diagram")} inline={true}>
        <Suspense fallback={null}>
          <MermaidDiagram source={segment.code} streaming={streaming} />
        </Suspense>
      </PanelErrorBoundary>
    ) : (
      <HighlightedCodeBlock
        key={segment.key}
        code={segment.code}
        deferHighlight={segment === growingBlock}
        language={segment.language}
        nestDepth={nestDepth}
        streaming={streaming}
        persistenceKey={
          codeBlockScope !== undefined ? `${codeBlockScope}\0${segment.key}` : undefined
        }
      />
    );
  }

  if (segment.kind === "checkbox") {
    return (
      <input
        key={segment.key}
        type="checkbox"
        checked={segment.checked}
        disabled
        tabIndex={-1}
        aria-label={segment.checked ? t("Completed task") : t("Incomplete task")}
      />
    );
  }

  if (segment.kind === "local-media") {
    return identity ? (
      <LocalMediaEmbed
        key={JSON.stringify([segment.key, identity.threadId, identity.messageId, segment.path])}
        {...identity}
        path={segment.path}
        mediaKind={segment.mediaKind}
        alt={segment.alt}
        streaming={streaming}
      />
    ) : (
      <span key={segment.key}>{segment.alt}</span>
    );
  }

  if (segment.kind === "html") {
    const Tag = inline ? "span" : "div";
    return <Tag key={segment.key} dangerouslySetInnerHTML={{ __html: segment.html }} />;
  }

  const Tag = segment.tag;
  const openProp =
    Tag === "details"
      ? (details?.overrides?.get(segment.key) ?? (segment.open ? true : undefined))
      : segment.open;
  const props = {
    start: segment.start,
    open: openProp,
    href: segment.href,
    target: segment.target,
    rel: segment.rel,
    ...(Tag === "details" && details
      ? {
          onToggle: (event: SyntheticEvent<HTMLElement>) => {
            if (event.currentTarget instanceof HTMLDetailsElement) {
              details.onToggle(segment.key, event.currentTarget.open);
            }
          },
        }
      : {}),
    ...segment.cell,
  };
  const single = segment.children.length === 1 ? segment.children[0] : undefined;
  const element =
    single?.kind === "html" ? (
      <Tag key={segment.key} {...props} dangerouslySetInnerHTML={{ __html: single.html }} />
    ) : (
      <Tag key={segment.key} {...props}>
        {segment.children.map((child) =>
          renderSegment(
            child,
            streaming,
            nestDepth,
            t,
            identity,
            codeBlockScope,
            growingBlock,
            details,
            INLINE_MEDIA_CONTAINERS.has(Tag),
          ),
        )}
      </Tag>
    );
  return Tag === "table" ? (
    <div className="md-table-scroll" key={segment.key}>
      {element}
    </div>
  ) : (
    element
  );
}

// Native word selection stops at spaces, dots and hyphens, so a double-click takes the whole snippet.
function selectInlineCode(event: MouseEvent<HTMLElement>) {
  const code = (event.target as Element).closest("code");
  if (code === null || code.closest("pre") !== null) return;
  event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(code);
}

function useStreamingMarkdown(source: string, scope: string | null) {
  const [frame, setFrame] = useState({ scope, text: source });
  const flush = useEffectEvent(() => setFrame({ scope, text: source }));
  const pending = scope !== null && frame.scope === scope && frame.text !== source ? frame : null;
  // Sample the latest committed source without restarting the timer on every token.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(flush, STREAM_RENDER_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  if (frame.scope !== scope) setFrame({ scope, text: source });
  return pending?.text ?? source;
}

export const MarkdownContent = memo(function MarkdownContent(props: MarkdownContentProps) {
  const { markdown: source, streaming, threadId, messageId } = props;
  const coalesce =
    streaming && (source.length >= STREAM_COALESCE_THRESHOLD || /`{3}|~{3}/u.test(source));
  const markdown = useStreamingMarkdown(
    source,
    coalesce ? `${threadId ?? ""}\0${messageId ?? ""}` : null,
  );
  return <MarkdownBody {...props} markdown={markdown} />;
});

const MarkdownBody = memo(function MarkdownBody({
  markdown,
  nestDepth = 0,
  threadId,
  messageId,
  allowLocalMedia = false,
  projectRoot,
  onOpenImage,
  compact,
  streaming,
  caretColorVar,
  className,
}: MarkdownContentProps) {
  const t = useT("timeline");
  const language = useLanguage();
  const [wordsEngine, setWordsEngine] = useState<WordsMarkdownEngine | null>(() =>
    getCachedWordsMarkdown(),
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- loads the lazy @pierre/words WASM markdown renderer off the initial bundle on cold first mount
  useEffect(() => {
    if (wordsEngine !== null) return;
    let cancelled = false;
    void loadWordsMarkdown()
      .then((engine) => {
        if (!cancelled) setWordsEngine(engine);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [wordsEngine]);

  const activeEngine = wordsEngine ?? getCachedWordsMarkdown();

  const [parseBlocks] = useState(createBlockParser);
  const parsed = useMemo(() => {
    if (activeEngine === null) return null;
    try {
      if (streaming) {
        return parseBlocks(activeEngine, markdown, allowLocalMedia, language, true);
      }
      const parse = () =>
        parseBlocks(activeEngine, markdown, allowLocalMedia, language, false).segments;
      if (getCachedMarkdownSanitizer() === null) {
        return { segments: parse(), openTrailingFence: false };
      }
      // Rendering and sanitization are page-wide. Project roots only resolve links on click.
      return {
        segments: cacheMarkdownSegments(
          markdown,
          `words-default:${language}`,
          false,
          allowLocalMedia,
          parse,
        ),
        openTrailingFence: false,
      };
    } catch {
      return null;
    }
  }, [activeEngine, markdown, parseBlocks, streaming, allowLocalMedia, language]);
  const segments = parsed?.segments ?? null;

  const detailsScope = threadId || messageId ? `${threadId ?? ""}\0${messageId ?? ""}` : null;
  const [detailsState, setDetailsState] = useState<{
    readonly scope: string | null;
    readonly overrides: ReadonlyMap<string, boolean>;
  }>(() => ({ scope: detailsScope, overrides: new Map() }));
  if (detailsState.scope !== detailsScope) {
    setDetailsState({ scope: detailsScope, overrides: new Map() });
  }
  const detailsController: DetailsToggleController = {
    overrides: detailsState.scope === detailsScope ? detailsState.overrides : undefined,
    onToggle: (key, open) => {
      setDetailsState((prev) => {
        if (prev.scope === detailsScope && prev.overrides.get(key) === open) return prev;
        const next = new Map(prev.scope === detailsScope ? prev.overrides : undefined);
        next.set(key, open);
        return { scope: detailsScope, overrides: next };
      });
    },
  };

  const identity = allowLocalMedia && threadId && messageId ? { threadId, messageId } : undefined;
  const codeBlockScope = threadId && messageId ? `${threadId}\0${messageId}` : undefined;

  const rootClassName = ["cockpit-prose", compact ? "cockpit-prose-compact" : "", className ?? ""]
    .filter((token) => token.length > 0)
    .join(" ");

  const streamStyle =
    streaming && caretColorVar
      ? ({
          "--stream-caret": caretColorVar.startsWith("--")
            ? `var(${caretColorVar})`
            : caretColorVar,
        } as CSSProperties)
      : undefined;

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target || target.closest(".cockpit-prose") !== event.currentTarget) return;

    const imageEl = target.closest("img");
    if (imageEl && onOpenImage && !imageEl.closest("a[href]")) {
      const allImgs = Array.from(event.currentTarget.querySelectorAll("img[src]"));
      const gallery: LightboxImage[] = [];
      let clickedIndex = -1;
      for (const img of allImgs) {
        const src = img.getAttribute("src");
        if (!src) continue;
        if (img === imageEl) {
          clickedIndex = gallery.length;
        }
        gallery.push({ src, name: img.getAttribute("alt") || t("Image") });
      }
      if (gallery.length > 0 && clickedIndex >= 0) {
        onOpenImage(gallery, clickedIndex);
      }
      return;
    }

    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return;

    const parsed = parseMarkdownLinkTarget(rawHref, projectRoot);
    if (parsed.kind === "ignore") {
      if (!/^mailto:/i.test(rawHref.trim())) {
        event.preventDefault();
      }
      return;
    }
    event.preventDefault();

    const { selectThread, openInEditor, openExternal, serverConfig } = useCockpitStore.getState();
    if (parsed.kind === "thread") {
      selectThread(parsed.threadId);
      return;
    }
    if (parsed.kind === "editor") {
      const editor = resolvePreferredEditor(serverConfig.config?.availableEditors);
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
      <div
        className={`${rootClassName} whitespace-pre-wrap text-[var(--ink-prose)]`}
        data-streaming={streaming ? "true" : undefined}
        style={streamStyle}
      >
        {markdown}
      </div>
    );
  }

  const growingBlock = streaming
    ? growingCodeBlock(segments, parsed?.openTrailingFence ?? false)
    : undefined;
  return (
    <div
      className={rootClassName}
      data-streaming={streaming ? "true" : undefined}
      style={streamStyle}
      onClick={handleClick}
      onDoubleClick={selectInlineCode}
    >
      {segments.map((segment) =>
        renderSegment(
          segment,
          Boolean(streaming),
          nestDepth,
          t,
          identity,
          codeBlockScope,
          growingBlock,
          detailsController,
        ),
      )}
    </div>
  );
});

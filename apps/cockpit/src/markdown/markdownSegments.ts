import type { TdHTMLAttributes } from "react";

import { sanitizeHtmlFailClosed } from "./highlightedCode.ts";
import { hasOpenTrailingFence, splitMarkdownBlocks } from "./markdownBlocks.ts";
import {
  escapeHtmlText,
  getCachedMarkdownSanitizer,
  type LocalMarkdownMedia,
} from "./sanitizeBridge.ts";
import type { WordsMarkdownEngine } from "./wordsBridge.ts";

export type MarkdownContainerTag =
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

const MAX_FILE_PILL_LABEL_LENGTH = 512;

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

export const INLINE_MEDIA_CONTAINERS = new Set<MarkdownContainerTag>([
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

export function enhanceSanitizedHtml(safeHtml: string, wrapTables = true): string {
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
export function createBlockParser() {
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

export function growingCodeBlock(
  segments: ReadonlyArray<MarkdownSegment>,
  openTrailingFence: boolean,
) {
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

import { isLocalEditorFileUrl, LOCAL_FILE_LINK_SCHEMES } from "@hobotnica/contracts";

import {
  decodeEntities,
  element,
  MAX_NESTING_DEPTH,
  type MarkdownNode,
  text,
  textContent,
  UNICODE_WHITESPACE,
} from "./markdownEntities.ts";
import {
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  parseMarkdownSandboxFileLink,
} from "./markdownLinks.ts";
import { THREAD_LINK_PROTOCOL } from "./mcpIdentity.ts";

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const RAW_TEXT_TAGS = /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/;
const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);
const HTML_ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const LEADING_NEWLINE = /\r\n|\r|\n/y;

export interface HtmlTokenMemo {
  readonly lastGt: number;
  deadOpenTags: Set<number> | undefined;
}

export type HtmlToken =
  | { readonly kind: "other"; readonly start: number; readonly end: number }
  | {
      readonly kind: "close";
      readonly start: number;
      readonly end: number;
      readonly tagName: string;
    }
  | {
      readonly kind: "open";
      readonly start: number;
      readonly end: number;
      readonly tagName: string;
      readonly attributes: string;
      readonly selfClosing: boolean;
    };

export function createHtmlTokenMemo(value: string): HtmlTokenMemo {
  return { lastGt: value.lastIndexOf(">"), deadOpenTags: undefined };
}

export function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameStop(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code === 32 || code === 47 || code === 62 || (code >= 9 && code <= 13)) {
    return true;
  }
  return code > 127 && UNICODE_WHITESPACE.test(value[index]!);
}

/** Linear HTML tag/comment scanner with memoized dead open-tag starts (O(n) worst case). */
export function scanHtmlToken(
  value: string,
  offset: number,
  memo: HtmlTokenMemo,
): HtmlToken | null {
  let cursor = offset;
  while (cursor < value.length) {
    const start = value.indexOf("<", cursor);
    if (start < 0) return null;
    const nextCode = value.charCodeAt(start + 1);
    if (nextCode === 33) {
      if (value.startsWith("<!--", start)) {
        const close = value.indexOf("-->", start + 4);
        return { kind: "other", start, end: close >= 0 ? close + 3 : value.length };
      }
      const close = value.indexOf(">", start + 2);
      return { kind: "other", start, end: close >= 0 ? close + 1 : value.length };
    }
    if (nextCode === 63) {
      const close = value.indexOf(">", start + 2);
      return { kind: "other", start, end: close >= 0 ? close + 1 : value.length };
    }
    if (start >= memo.lastGt) return null;
    if (nextCode === 47 && isAsciiLetter(value.charCodeAt(start + 2))) {
      let tagEnd = start + 3;
      while (tagEnd < value.length && !isTagNameStop(value, tagEnd)) tagEnd++;
      const close = value.indexOf(">", tagEnd);
      if (close < 0) return null;
      return {
        kind: "close",
        start,
        end: close + 1,
        tagName: value.slice(start + 2, tagEnd).toLowerCase(),
      };
    }
    if (isAsciiLetter(nextCode) && !memo.deadOpenTags?.has(start)) {
      let tagEnd = start + 2;
      while (tagEnd < value.length && !isTagNameStop(value, tagEnd)) tagEnd++;
      if (tagEnd < value.length) {
        let p = tagEnd;
        let failed = false;
        let visitedUnquotedLt: number[] | undefined;
        while (p < value.length) {
          const ch = value.charCodeAt(p);
          if (ch === 62) {
            return {
              kind: "open",
              start,
              end: p + 1,
              tagName: value.slice(start + 1, tagEnd).toLowerCase(),
              attributes: value.slice(tagEnd, p),
              selfClosing: p > tagEnd && value.charCodeAt(p - 1) === 47,
            };
          }
          if (ch === 34 || ch === 39) {
            const closeQuote = value.indexOf(ch === 34 ? '"' : "'", p + 1);
            if (closeQuote < 0) {
              failed = true;
              break;
            }
            p = closeQuote + 1;
            continue;
          }
          if (ch === 60) {
            (visitedUnquotedLt ??= []).push(p);
          }
          p++;
        }
        if (failed || p >= value.length) {
          const dead = (memo.deadOpenTags ??= new Set());
          dead.add(start);
          if (visitedUnquotedLt) {
            for (const lt of visitedUnquotedLt) dead.add(lt);
          }
        }
      }
    }
    cursor = start + 1;
  }
  return null;
}

function htmlProperties(source: string): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const match of source.matchAll(HTML_ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    const key = name.startsWith("data-")
      ? `data${name.slice(5).replace(/(?:^|-)([a-z])/g, (_, letter: string) => letter.toUpperCase())}`
      : name === "srcset"
        ? "srcSet"
        : name;
    if (!(key in properties))
      properties[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return properties;
}

export interface RawState {
  /** The raw-text element whose content the tokenizer is reading, until its end tag. */
  tag?: string | undefined;
  /** That element while the parser still inserts into it. */
  element?: MarkdownNode | undefined;
  readonly closed: WeakSet<MarkdownNode>;
}

/**
 * Rebuilds elements from raw HTML spread across a parent's children, tracking raw-text
 * tokenizer state (inside `<script>`, `<style>`, etc.) across sibling nodes.
 */
export function reparseRaw(parent: MarkdownNode, state: RawState, depth = 0): MarkdownNode[] {
  const output: MarkdownNode[] = [];
  const overflow: MarkdownNode[] = [];
  const stack: MarkdownNode[] = [];
  let closed = false;
  const top = () => {
    while (stack.length > 0 && state.closed.has(stack.at(-1)!)) stack.pop();
    return stack.at(-1);
  };
  const append = (node: MarkdownNode) => {
    const target = top();
    if (closed && !target) overflow.push(node);
    else (target?.children ?? output).push(node);
  };
  // In the parser's text mode any end tag closes the raw-text element; the tokenizer stays raw.
  const endTextMode = () => {
    if (state.element && state.tag !== "plaintext") state.closed.add(state.element);
    if (state.tag !== "plaintext") state.element = undefined;
  };
  for (const child of parent.children ?? []) {
    if (child.type !== "raw") {
      if (state.element) {
        if (child.type === "text") state.element.children!.push(text(child.value ?? ""));
        else if (child.type === "element" && !VOID_TAGS.has(child.tagName!)) {
          state.element.children!.push(text(textContent([child])));
          endTextMode();
        }
        continue;
      }
      const spilled =
        child.type === "element" && depth < MAX_NESTING_DEPTH
          ? reparseRaw(child, state, depth + 1)
          : [];
      append(child);
      spilled.forEach(append);
      continue;
    }
    const value = child.value ?? "";
    const memo = createHtmlTokenMemo(value);
    let offset = 0;
    const pushText = (end: number) => {
      if (end > offset) append(text(decodeEntities(value.slice(offset, end))));
    };
    for (;;) {
      if (state.tag) {
        const close = state.tag === "plaintext" ? null : new RegExp(`</${state.tag}\\s*>`, "ig");
        if (close) close.lastIndex = offset;
        const match = close?.exec(value);
        const end = match ? match.index : value.length;
        const content = value.slice(offset, end);
        const decoded = /^(?:textarea|title)$/.test(state.tag) ? decodeEntities(content) : content;
        if (content) {
          if (state.element) state.element.children!.push(text(decoded));
          else append(text(decoded));
        }
        if (!match) {
          offset = value.length;
          break;
        }
        offset = match.index + match[0].length;
        endTextMode();
        state.tag = undefined;
        continue;
      }
      const token = scanHtmlToken(value, offset, memo);
      if (!token) break;
      pushText(token.start);
      offset = token.end;
      if (token.kind === "open") {
        const tagName = token.tagName;
        if (CLOSES_PARAGRAPH.has(tagName)) {
          const paragraph = stack.map((node) => node.tagName).lastIndexOf("p");
          if (paragraph >= 0) stack.length = paragraph;
          else if (parent.tagName === "p" && !top()) closed = true;
        }
        const node = element(tagName, htmlProperties(token.attributes));
        append(node);
        if (/^(?:pre|textarea|listing)$/.test(tagName)) {
          LEADING_NEWLINE.lastIndex = offset;
          const nl = LEADING_NEWLINE.exec(value);
          if (nl) offset = LEADING_NEWLINE.lastIndex;
        }
        if (!VOID_TAGS.has(tagName) && !token.selfClosing) {
          if (RAW_TEXT_TAGS.test(tagName)) {
            if (depth + stack.length < MAX_NESTING_DEPTH) stack.push(node);
            state.tag = tagName;
            state.element = node;
          } else if (depth + stack.length < MAX_NESTING_DEPTH) {
            stack.push(node);
          }
        }
      } else if (token.kind === "close") {
        const tagName = token.tagName;
        top();
        const at = stack.map((node) => node.tagName).lastIndexOf(tagName);
        if (at >= 0) stack.length = at;
        else if (tagName === "br") append(element("br"));
        else if (tagName === "p") {
          // `</p>` with no paragraph open makes an empty one; inside a paragraph it ends it.
          if (parent.tagName === "p" && !closed) {
            stack.length = 0;
            closed = true;
          } else append(element("p"));
        }
      }
    }
    pushText(value.length);
  }
  // This parent's own end tag ends text mode too.
  if (state.element && parent.type === "element") endTextMode();
  parent.children = output;
  // The paragraph's own end tag, met with no paragraph open, makes an empty one.
  if (closed) overflow.push(element("p"));
  return overflow;
}

const SANITIZE_TAGS = new Set(
  "a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li ol p picture pre q rp rt ruby s samp section source span strike strong sub summary sup table tbody td tfoot th thead tr tt ul var".split(
    " ",
  ),
);
const TABLE_ONLY = new Set(["tbody", "td", "th", "thead", "tfoot", "tr"]);
const SRC_PROTOCOLS = ["http", "https", "file", "t3-context"];
const HREF_PROTOCOLS = [
  "http",
  "https",
  "irc",
  "ircs",
  "mailto",
  "xmpp",
  "file",
  "sandbox",
  "t3-citation",
  "t3-context",
  THREAD_LINK_PROTOCOL,
  ...LOCAL_FILE_LINK_SCHEMES,
];

function safeProtocol(value: string, protocols: readonly string[]): boolean {
  const colon = value.indexOf(":");
  const before = (character: string) => {
    const at = value.indexOf(character);
    return at > -1 && colon > at;
  };
  if (colon < 0 || before("/") || before("?") || before("#")) return true;
  return protocols.some((protocol) => colon === protocol.length && value.startsWith(protocol));
}

const normalizeHttpScheme = (url: string) =>
  url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
const COLOR_SCHEME_MEDIA = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i;

function normalizeLocalFileHref(href: string): string {
  if (/^sandbox:/i.test(href)) {
    return parseMarkdownSandboxFileLink(href) ? href.replace(/^sandbox:/i, "sandbox:") : "";
  }
  try {
    const url = new URL(href);
    return isLocalEditorFileUrl(url) ? url.href : href;
  } catch {
    return href;
  }
}

/**
 * Extraction-only allowlist pass for image theme variants, local paths, and link schemes.
 * Never used to produce browser HTML.
 */
export function sanitize(
  nodes: MarkdownNode[],
  inTable = false,
  pictureThemeSrcs: WeakMap<
    MarkdownNode,
    { dataDarkSrc?: string; dataLightSrc?: string }
  > = new WeakMap(),
): MarkdownNode[] {
  return nodes.flatMap((node): MarkdownNode[] => {
    if (node.type !== "element") return node.type === "raw" ? [] : [node];
    const tagName = node.tagName!;
    // A template's content is an inert fragment the renderer never shows, so none of it counts.
    if (tagName === "script" || tagName === "template") return [];
    if (tagName === "picture") {
      const image = node.children?.find((child) => child.tagName === "img");
      if (image) {
        const derived: { dataDarkSrc?: string; dataLightSrc?: string } = {};
        for (const source of node.children ?? []) {
          if (source.tagName !== "source") continue;
          const media = source.properties?.media;
          const scheme =
            typeof media === "string"
              ? COLOR_SCHEME_MEDIA.exec(media)?.[1]?.toLowerCase()
              : undefined;
          const candidate = source.properties?.srcSet;
          const url =
            typeof candidate === "string"
              ? candidate.trim().split(/\s/, 1)[0]?.replace(/,+$/, "")
              : "";
          const key = scheme === "dark" ? "dataDarkSrc" : "dataLightSrc";
          if (scheme && url && derived[key] === undefined) {
            derived[key] = isWindowsDrivePathHref(url)
              ? `file:///${url.replaceAll("\\", "/")}`
              : url;
          }
        }
        pictureThemeSrcs.set(image, derived);
      }
      if (node.children)
        node.children = node.children.filter((child) => child.tagName !== "source");
    }
    const children = sanitize(
      node.children ?? [],
      inTable || tagName === "table",
      pictureThemeSrcs,
    );
    if (!SANITIZE_TAGS.has(tagName) || (TABLE_ONLY.has(tagName) && !inTable)) return children;
    const properties = { ...node.properties };
    // Never admit authored data-*-src attributes; only <picture><source> populates theme srcs.
    delete properties.dataLocalSrc;
    delete properties.dataDarkSrc;
    delete properties.dataLightSrc;
    if (tagName === "img") {
      const derived = pictureThemeSrcs.get(node);
      if (derived?.dataDarkSrc !== undefined) properties.dataDarkSrc = derived.dataDarkSrc;
      if (derived?.dataLightSrc !== undefined) properties.dataLightSrc = derived.dataLightSrc;
      const src = properties.src;
      if (typeof src === "string" && isWindowsDrivePathHref(src)) properties.dataLocalSrc = src;
      for (const key of ["src", "dataDarkSrc", "dataLightSrc"]) {
        const value = properties[key];
        if (typeof value !== "string") continue;
        const normalized = normalizeHttpScheme(value);
        if (safeProtocol(normalized, SRC_PROTOCOLS)) properties[key] = normalized;
        else delete properties[key];
      }
    }
    if (tagName === "a" && typeof properties.href === "string") {
      const href = normalizeLocalFileHref(normalizeHttpScheme(properties.href));
      if (safeProtocol(href, HREF_PROTOCOLS)) properties.href = href;
      else delete properties.href;
    }
    return [{ ...node, properties, children }];
  });
}

/** A bare `<a>` that nothing closes is a placeholder the reply typed, so it reads as text. */
export function preserveBareAnchorPlaceholders(root: MarkdownNode) {
  const anchors: Array<MarkdownNode | null> = [];
  let rawTextTag: string | undefined;
  const visit = (node: MarkdownNode) => {
    if (node.type === "raw" && node.value !== undefined) {
      const value = node.value;
      const memo = createHtmlTokenMemo(value);
      let offset = 0;
      while (rawTextTag !== "plaintext") {
        if (rawTextTag) {
          const matcher = new RegExp(`</${rawTextTag}\\s*>`, "gi");
          matcher.lastIndex = offset;
          const match = matcher.exec(value);
          if (!match) break;
          offset = matcher.lastIndex;
          rawTextTag = undefined;
          continue;
        }
        const token = scanHtmlToken(value, offset, memo);
        if (!token) break;
        offset = token.end;
        if (token.kind === "open") {
          if (RAW_TEXT_TAGS.test(token.tagName)) rawTextTag = token.tagName;
          else if (token.tagName === "a") {
            const whole = value.slice(token.start, token.end);
            anchors.push(value === whole && /^<a\s*\/?>$/i.test(whole) ? node : null);
          }
        } else if (
          token.kind === "close" &&
          token.tagName === "a" &&
          /^<\/a\s*>$/i.test(value.slice(token.start, token.end))
        ) {
          anchors.pop();
        }
      }
    }
    node.children?.forEach(visit);
  };
  visit(root);
  for (const anchor of anchors) if (anchor) anchor.type = "text";
}

export type ChatMarkdownImageProperties = {
  readonly src?: unknown;
  readonly dataLocalSrc?: unknown;
  readonly dataDarkSrc?: unknown;
  readonly dataLightSrc?: unknown;
};

/** Keep the authored path for file links and normalize Windows separators for classification. */
export function chatMarkdownImageSource(
  properties?: ChatMarkdownImageProperties,
  theme?: "dark" | "light",
) {
  const themeSrc =
    theme === undefined
      ? undefined
      : properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"];
  const localSrc = typeof themeSrc === "string" ? undefined : properties?.dataLocalSrc;
  const source =
    typeof themeSrc === "string"
      ? themeSrc
      : typeof localSrc === "string"
        ? localSrc
        : properties?.src;
  if (typeof source !== "string") return null;
  const authoredSrc = normalizeMarkdownLinkDestination(source);
  return {
    authoredSrc,
    classifiedSrc: typeof localSrc === "string" ? authoredSrc.replaceAll("\\", "/") : authoredSrc,
  };
}

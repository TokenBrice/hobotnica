import DOMPurify, { type Config, type DOMPurify as DOMPurifyInstance } from "dompurify";

import { getT } from "../i18n/index.ts";
import type { LocalMarkdownMedia } from "./sanitizeBridge.ts";
import { escapeHtmlText } from "./sanitizeBridge.ts";

const SAFE_LINK_SCHEMES = new Set(["http:", "https:", "mailto:", "hobotnica-thread:", "file:"]);
const SAFE_DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i;
const SAFE_CLASS_PATTERNS: ReadonlyArray<RegExp> = [
  /^language-[a-z0-9_+-]+$/i,
  /^shiki(?:-[a-z0-9_-]+)?$/i,
  /^hljs(?:-[a-z0-9_-]+)?$/i,
  /^code-[a-z0-9_-]+$/i,
  /^highlights(?:-[a-z0-9_-]+)?$/i,
];
const ALLOWED_STYLE_PROPERTIES = new Set(["color", "font-style", "font-weight"]);
const SAFE_HLS_PROP_PATTERN = /^--hls-[a-z0-9_-]+$/i;
const SAFE_HLS_VALUE_PATTERN =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?)\(\s*[0-9.,\s/%deg+-]+\s*\)|light-dark\(\s*#[0-9a-f]{3,8}\s*,\s*#[0-9a-f]{3,8}\s*\)|normal|italic|oblique|bold|bolder|lighter|[1-9]00|none|underline|line-through|transparent|currentcolor|inherit)$/i;
const SAFE_BG_COLOR_PATTERN =
  /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[0-9.,\s/%]+\s*\)|light-dark\(\s*#[0-9a-f]{3,8}\s*,\s*#[0-9a-f]{3,8}\s*\))$/i;
const SAFE_TEXT_DECORATION_PATTERN =
  /^(?:none|underline|line-through)(?:\s+(?:underline|line-through))*$/i;
const UNSAFE_STYLE_VALUE_PATTERN =
  /(?:url\s*\(|expression\s*\(|image(?:-set)?\s*\(|@import|javascript:|vbscript:|\\|\/\*)/i;
const CONTROL_AND_SPACE_PATTERN = /[\u0000-\u0020\u007f-\u009f]+/g;

const ALLOWED_TAGS = [
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "code",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "input",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "s",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
];

const ALLOWED_ATTR = [
  "align",
  "alt",
  "checked",
  "class",
  "colspan",
  "data-lang",
  "data-thread-id",
  "decoding",
  "disabled",
  "height",
  "href",
  "loading",
  "open",
  "rel",
  "rowspan",
  "src",
  "start",
  "style",
  "target",
  "title",
  "type",
  "width",
];

// Explicit allowlist including `hobotnica-thread:`, absolute `file:///`, safe inline data images, and non-protocol-relative paths.
const ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|hobotnica-thread):|file:\/\/\/|data:image\/(?:png|jpeg|jpg|webp|gif);base64,|(?:\/(?![/\\])|\.\/|\.\.\/|#|\?))/i;

const SANITIZE_CONFIG: Config = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  // Custom ALLOWED_URI_REGEXP causes DOMPurify to strip non-URI attributes unless listed here.
  ADD_URI_SAFE_ATTR: [
    "align",
    "checked",
    "colspan",
    "decoding",
    "disabled",
    "height",
    "loading",
    "open",
    "rowspan",
    "start",
    "type",
    "width",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: true,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP,
  FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "svg", "math"],
  FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "srcdoc"],
};

let defaultPurifier: DOMPurifyInstance | null = null;

function getDefaultPurifier(): DOMPurifyInstance | null {
  if (defaultPurifier !== null) return defaultPurifier;
  if (typeof globalThis.window === "undefined") return null;
  // Module-local instance avoids stale hooks accumulating on the global DOMPurify singleton across reloads.
  const instance = DOMPurify(globalThis.window);
  if (!instance.isSupported) return null;
  defaultPurifier = instance;
  return instance;
}

const mediaCollectors = new WeakMap<
  DOMPurifyInstance,
  { readonly nodes: WeakMap<Element, LocalMarkdownMedia>; readonly paths: Set<string> }
>();

function localMediaPath(src: string) {
  let path: string;
  try {
    path = decodeURIComponent(src.replace(/^file:\/\/(?=\/)/i, ""));
  } catch {
    return null;
  }
  path = path.replace(/^\/(?=[a-z]:[\\/])/i, "");
  if (path.length > 1024 || /[\u0000-\u001f\u007f]/.test(path)) return null;
  return /^(?:\/(?![/\\])|[a-z]:[/\\])/i.test(path) ? path : null;
}

const configuredPurifiers = new WeakSet<DOMPurifyInstance>();

function normalizeSchemeCheck(raw: string): string {
  return raw.trim().replace(CONTROL_AND_SPACE_PATTERN, "");
}

function isSafeRelativeUrl(normalized: string): boolean {
  if (
    normalized.length === 0 ||
    normalized.startsWith("//") ||
    normalized.startsWith("\\\\") ||
    normalized.startsWith("/\\") ||
    normalized.startsWith("\\/")
  ) {
    return false;
  }
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    normalized.startsWith("#") ||
    normalized.startsWith("?")
  );
}

/** Allow only http(s), mailto, `hobotnica-thread://`, and non-protocol-relative paths. */
export function isSafeCockpitHref(rawHref: string): boolean {
  const normalized = normalizeSchemeCheck(rawHref);
  if (normalized.length === 0) return false;
  if (isSafeRelativeUrl(normalized)) return true;
  const schemeMatch = /^([a-z][a-z0-9+.-]*:)/i.exec(normalized);
  if (schemeMatch === null) return false;
  const scheme = schemeMatch[1]?.toLowerCase() ?? "";
  if (!SAFE_LINK_SCHEMES.has(scheme)) return false;
  if (scheme === "hobotnica-thread:") {
    return /^hobotnica-thread:\/\/[a-zA-Z0-9._:/?=&%#-]+$/i.test(normalized);
  }
  if (scheme === "file:") {
    return /^file:\/\/\/[^\s<>"]+$/i.test(normalized);
  }
  try {
    const parsed = new URL(normalized);
    return SAFE_LINK_SCHEMES.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

/** Allow only minted `/api/assets/` URLs and safe raster `data:image/*;base64,` payloads for `<img src>`. */
export function isSafeCockpitImageSrc(rawSrc: string): boolean {
  const normalized = normalizeSchemeCheck(rawSrc);
  if (normalized.length === 0) return false;
  if (
    /^\/api\/assets\/[^\s<>"]+$/i.test(normalized) &&
    !normalized.includes("..") &&
    !/%2e/i.test(normalized)
  ) {
    return true;
  }
  return SAFE_DATA_IMAGE_PATTERN.test(normalized);
}

function sanitizeClassList(rawClass: string): string {
  const kept: Array<string> = [];
  for (const token of rawClass.split(/\s+/u)) {
    if (token.length === 0) continue;
    if (SAFE_CLASS_PATTERNS.some((pattern) => pattern.test(token))) {
      kept.push(token);
    }
  }
  return kept.join(" ");
}

function sanitizeInlineStyle(rawStyle: string): string {
  const kept: Array<string> = [];
  for (const declaration of rawStyle.split(";")) {
    const colonIndex = declaration.indexOf(":");
    if (colonIndex <= 0) continue;
    const prop = declaration.slice(0, colonIndex).trim().toLowerCase();
    const value = declaration.slice(colonIndex + 1).trim();
    if (value.length === 0 || UNSAFE_STYLE_VALUE_PATTERN.test(value)) continue;
    if (ALLOWED_STYLE_PROPERTIES.has(prop)) {
      kept.push(`${prop}:${value}`);
    } else if (SAFE_HLS_PROP_PATTERN.test(prop) && SAFE_HLS_VALUE_PATTERN.test(value)) {
      kept.push(`${prop}:${value}`);
    } else if (prop === "background-color" && SAFE_BG_COLOR_PATTERN.test(value)) {
      kept.push(`${prop}:${value}`);
    } else if (prop === "text-decoration" && SAFE_TEXT_DECORATION_PATTERN.test(value)) {
      kept.push(`${prop}:${value}`);
    }
  }
  return kept.join(";");
}

function ensureHooks(purifier: DOMPurifyInstance): void {
  if (configuredPurifiers.has(purifier)) return;
  purifier.addHook("uponSanitizeElement", (node, { tagName }) => {
    if (tagName !== "q" || !mediaCollectors.has(purifier)) return;
    // DOMPurify unwraps quotes before it sanitizes their children.
    for (const image of (node as Element).querySelectorAll("img[src]")) {
      if (!isSafeCockpitImageSrc(image.getAttribute("src") ?? "")) image.removeAttribute("src");
    }
  });
  purifier.addHook("uponSanitizeAttribute", (node, event) => {
    if (
      mediaCollectors.has(purifier) &&
      node.tagName.toLowerCase() === "img" &&
      event.attrName === "src" &&
      /^[a-z]:(?:[/\\]|%5c)/i.test(event.attrValue)
    ) {
      event.attrValue = `file:///${event.attrValue}`;
    }
  });
  purifier.addHook("afterSanitizeAttributes", (node) => {
    const tag = node.tagName.toLowerCase();

    if (tag === "input") {
      const inputType = (node.getAttribute("type") ?? "").trim().toLowerCase();
      const parent = node.parentElement;
      const parentTag = parent?.tagName.toLowerCase() ?? "";
      const isLooseTaskCheckbox =
        parentTag === "p" &&
        parent?.parentElement?.tagName.toLowerCase() === "li" &&
        parent.firstElementChild === node;
      if (inputType !== "checkbox" || (parentTag !== "li" && !isLooseTaskCheckbox)) {
        node.remove();
        return;
      }
      const isChecked = node.hasAttribute("checked");
      for (const attr of Array.from(node.attributes)) {
        if (attr.name !== "type" && attr.name !== "checked" && attr.name !== "disabled") {
          node.removeAttribute(attr.name);
        }
      }
      const t = getT("timeline");
      node.setAttribute("type", "checkbox");
      node.setAttribute("disabled", "");
      node.setAttribute("tabindex", "-1");
      node.setAttribute("aria-label", isChecked ? t("Completed task") : t("Incomplete task"));
      if (isChecked) {
        node.setAttribute("checked", "");
      }
      return;
    }

    if (node.hasAttribute("class")) {
      const cleanedClass = sanitizeClassList(node.getAttribute("class") ?? "");
      if (cleanedClass.length === 0) {
        node.removeAttribute("class");
      } else {
        node.setAttribute("class", cleanedClass);
      }
    }

    if (node.hasAttribute("style")) {
      const cleaned = sanitizeInlineStyle(node.getAttribute("style") ?? "");
      if (cleaned.length === 0) {
        node.removeAttribute("style");
      } else {
        node.setAttribute("style", cleaned);
      }
    }

    if (tag === "a" && node.hasAttribute("href")) {
      const href = node.getAttribute("href") ?? "";
      if (!isSafeCockpitHref(href)) {
        node.removeAttribute("href");
        node.removeAttribute("target");
        node.removeAttribute("rel");
      } else if (/^https?:/i.test(normalizeSchemeCheck(href))) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      } else {
        node.removeAttribute("target");
        node.removeAttribute("rel");
      }
    }

    if (tag === "img") {
      const src = node.getAttribute("src") ?? "";
      if (!isSafeCockpitImageSrc(src)) {
        const collector = mediaCollectors.get(purifier);
        const path =
          collector && !node.closest("blockquote, pre, code") ? localMediaPath(src) : null;
        const extension = path?.split(".").at(-1)?.toLowerCase() ?? "";
        const mediaKind = /^(png|jpe?g|webp|gif)$/.test(extension)
          ? "image"
          : /^(mp4|webm)$/.test(extension)
            ? "video"
            : /^(mp3|wav|ogg|m4a)$/.test(extension)
              ? "audio"
              : null;
        if (
          collector &&
          path &&
          mediaKind &&
          (mediaKind === "image"
            ? collector.paths.has(path) || collector.paths.size < 32
            : !node.closest("a"))
        ) {
          const alt = node.getAttribute("alt") ?? "";
          if (mediaKind === "image") collector.paths.add(path);
          collector.nodes.set(node, { path, mediaKind, alt });
          node.removeAttribute("src");
          return;
        }
        node.removeAttribute("src");
        const alt = node.getAttribute("alt")?.trim() ?? "";
        const doc = node.ownerDocument;
        if (alt.length > 0 && doc && node.parentNode) {
          const fallback = doc.createElement("span");
          fallback.textContent = alt;
          node.parentNode.replaceChild(fallback, node);
        } else {
          node.remove();
        }
      }
    }
  });
  configuredPurifiers.add(purifier);
}

/**
 * Sanitize rendered markdown or syntax-highlighted HTML through DOMPurify.
 * Fails closed to entity-escaped text if invoked outside a DOM environment.
 */
export function sanitizeMarkdownHtml(html: string, purifier?: DOMPurifyInstance): string {
  if (html.length === 0) return "";
  const activePurifier = purifier ?? getDefaultPurifier();
  if (activePurifier === null || !activePurifier.isSupported) {
    return escapeHtmlText(html);
  }
  ensureHooks(activePurifier);
  return String(activePurifier.sanitize(html, SANITIZE_CONFIG));
}

export function sanitizeMarkdownMediaHtml(
  html: string,
  nodes: WeakMap<Element, LocalMarkdownMedia>,
): string | DocumentFragment {
  const activePurifier = getDefaultPurifier();
  if (activePurifier === null || !activePurifier.isSupported) return escapeHtmlText(html);
  ensureHooks(activePurifier);
  mediaCollectors.set(activePurifier, { nodes, paths: new Set() });
  try {
    return activePurifier.sanitize(html, { ...SANITIZE_CONFIG, RETURN_DOM_FRAGMENT: true });
  } finally {
    mediaCollectors.delete(activePurifier);
  }
}

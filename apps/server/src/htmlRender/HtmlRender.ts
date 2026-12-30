import { characterEntities } from "character-entities";
import type { ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { safeDecodeURIComponent } from "@hobotnica/shared/markdownLinks";
import { isNetworkPath } from "@hobotnica/shared/path";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MEASURE_FONTS,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
  type HtmlRenderReference,
} from "@hobotnica/shared/htmlRender";
import {
  HOBOTNICA_DARK_THEME_COLORS,
  HOBOTNICA_LIGHT_THEME_COLORS,
  type ThemeAppearance,
} from "@hobotnica/shared/themePalettes";
import * as Digest from "effect/crypto/Digest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { openMediaFile, streamMediaFile } from "../assets/MediaFile.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../security/serverInternalPaths.ts";
import { makeManagedWorktreeFileExclusion } from "../worktreesDirectory.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as ServerConfig from "../config.ts";
import * as HeadlessChrome from "./headlessChrome.ts";
import * as WarmChromePool from "./warmChromePool.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * MIB;
const MAX_PAGE_BYTES = 25 * MIB;
const HTML_FILE_EXTENSION = /\.html?$/i;
// Like the image check, judge the bytes: a renamed .env or key does not start like a page.
const HTML_DOCUMENT_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;
// Round up so a size just over a limit never reads as the limit itself.
const formatMib = (bytes: number) => `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;

export class HtmlRenderFileError extends Schema.TaggedError<HtmlRenderFileError>()(
  "HtmlRenderFileError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.path} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  }
}

export class HtmlRenderFileNotFoundError extends Schema.TaggedError<HtmlRenderFileNotFoundError>()(
  "HtmlRenderFileNotFoundError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.path} does not exist. Write the file first or fix the path, or pass html instead.`;
  }
}

export class HtmlRenderFileTooLargeError extends Schema.TaggedError<HtmlRenderFileTooLargeError>()(
  "HtmlRenderFileTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; a page must be at most ${formatMib(MAX_PAGE_BYTES)}.`;
  }
}

export class HtmlRenderImagesNotFoundError extends Schema.TaggedError<HtmlRenderImagesNotFoundError>()(
  "HtmlRenderImagesNotFoundError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `These local images could not be read: ${this.paths.join(", ")}. Use absolute paths to existing image files, or remove them.`;
  }
}

export class HtmlRenderLocalImageAccessError extends Schema.TaggedError<HtmlRenderLocalImageAccessError>()(
  "HtmlRenderLocalImageAccessError",
  {},
) {
  override get message(): string {
    return "Local HTML and images must be inside the calling thread's workspace. Use inline HTML or a workspace file.";
  }
}

export class HtmlRenderImageTooLargeError extends Schema.TaggedError<HtmlRenderImageTooLargeError>()(
  "HtmlRenderImageTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; each local image must be at most ${formatMib(MAX_IMAGE_BYTES)}.`;
  }
}

export class HtmlRenderPageTooLargeError extends Schema.TaggedError<HtmlRenderPageTooLargeError>()(
  "HtmlRenderPageTooLargeError",
  { sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `With its images inlined the page is ${formatMib(this.sizeBytes)}; the limit is ${formatMib(MAX_PAGE_BYTES)}. Use smaller images.`;
  }
}

export class HtmlRenderViewportHeightError extends Schema.TaggedError<HtmlRenderViewportHeightError>()(
  "HtmlRenderViewportHeightError",
  { found: Schema.String },
) {
  override get message(): string {
    return `The page uses a viewport height unit (${this.found}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`;
  }
}

// Check only stylesheets and style attributes, even inside scripts; skip comments whole.
// Consume unclosed comments, tags, or quotes through EOF to keep both patterns linear.
const CSS_SOURCE =
  /<!--[\s\S]*?(?:-->|$)|<style\b[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
const VIEWPORT_HEIGHT_LENGTH = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])`;
// In CSS, skip comments, strings (ended by a newline, as CSS does) and unquoted url() bodies whole,
// so a length may follow `/`, as in `*/100vh` or `14px/3vh`. Escapes go first, running on
// through their identifier (`.h\/100vh`): after one, a quote or `/*` is plain text.
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S][\w-]*|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|((?<![\w.+\\-])${VIEWPORT_HEIGHT_LENGTH})`,
  "gi",
);

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

const decodeHtmlAttribute = (value: string) =>
  value.replace(
    /&(?:#(?:x([\da-f]+)|(\d+));?|([a-z][\da-z]*);|(quot|amp|lt|gt)(?![A-Za-z0-9=]))/gi,
    (reference: string, hex?: string, decimal?: string, named?: string, bareName?: string) => {
      if (hex !== undefined || decimal !== undefined) {
        const point = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
        return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
          ? String.fromCodePoint(point)
          : "\uFFFD";
      }
      const name = named ?? bareName ?? "";
      return Object.hasOwn(characterEntities, name)
        ? ((characterEntities as Readonly<Record<string, string>>)[name] ?? reference)
        : reference;
    },
  );

const rejectViewportHeight = (html: string) => {
  for (const [, sheet, doubleQuoted, singleQuoted, unquoted] of html.matchAll(CSS_SOURCE)) {
    const css = sheet ?? decodeHtmlAttribute(doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    const found = findInCss(css);
    if (found !== undefined) return Effect.fail(new HtmlRenderViewportHeightError({ found }));
  }
  return Effect.void;
};

export class HtmlRenderStoreError extends Schema.TaggedError<HtmlRenderStoreError>()(
  "HtmlRenderStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The HTML render could not be saved.";
  }
}

export type HtmlRenderPrepareError =
  | HtmlRenderImagesNotFoundError
  | HtmlRenderLocalImageAccessError
  | HtmlRenderImageTooLargeError
  | HtmlRenderPageTooLargeError
  | HtmlRenderViewportHeightError;

export type HtmlRenderSource =
  | { readonly html: string; readonly localImageRoot?: Effect.Effect<string | null> }
  | { readonly path: string; readonly localImageRoot?: Effect.Effect<string | null> };

export interface HtmlPreview {
  readonly png: string;
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<HeadlessChrome.ConsoleMessage>;
  readonly missingImages?: ReadonlyArray<string>;
}

export class HtmlRender extends Context.Service<
  HtmlRender,
  {
    readonly prepare: (
      html: string,
      localImageRoot?: Effect.Effect<string | null>,
    ) => Effect.Effect<string, HtmlRenderPrepareError>;
    readonly publish: (
      input: HtmlRenderSource & {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly height?: number | undefined;
      },
    ) => Effect.Effect<
      HtmlRenderReference,
      | HtmlRenderFileError
      | HtmlRenderFileNotFoundError
      | HtmlRenderFileTooLargeError
      | HtmlRenderPrepareError
      | HtmlRenderStoreError
    >;
    readonly preview: (
      input: HtmlRenderSource & {
        readonly threadId?: ThreadId | undefined;
        readonly width?: number | undefined;
        readonly appearance?: ThemeAppearance | undefined;
      },
    ) => Effect.Effect<
      HtmlPreview,
      | HtmlRenderFileError
      | HtmlRenderFileNotFoundError
      | HtmlRenderFileTooLargeError
      | Exclude<HtmlRenderPrepareError, HtmlRenderImagesNotFoundError>
      | PreviewBrowser.PreviewBrowserInstallError
      | PreviewBrowserHost.PreviewBrowserHostError
      | HeadlessChrome.HtmlRenderBrowserError
    >;
  }
>()("hobotnica/htmlRender/HtmlRender") {}

const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:file:\/\/(?=\/(?![\\/]))|file:\/\/\/(?=[a-z]:[\\/]))?(?:/(?![\\/])|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\r\n"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
// The lookahead-and-backreference makes the tag name atomic, so an unterminated tag cannot backtrack quadratically.
const HTML_TOKEN = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(\/?)(?=([a-z][^\s"'<>/=]*))\2${HTML_TAG_END}|<[!/?]${HTML_TAG_END}`,
  "gi",
);
const HTML_TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?/g;
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/i;
const CODE_ELEMENT = /^(?:script|style)$/;
const TEXT_ELEMENT = /^(?:textarea|title|xmp|iframe|noembed|noframes|noscript)$/;
const FOREIGN_ELEMENT = /^(?:svg|math)$/;
// Elements inside SVG/MathML whose children browsers parse as HTML again.
const HTML_INTEGRATION_POINT = /^(?:svg (?:foreignobject|desc)|math (?:mi|mo|mn|ms|mtext))$/;
const blank = (source: string) => source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));
const blankPlainTextAttrs = (tag: string) =>
  tag.replace(HTML_TAG_ATTR, (attr, name: string, value: string | undefined) =>
    value && PLAIN_TEXT_ATTR.test(name) ? attr.slice(0, -value.length) + blank(value) : attr,
  );

// Text content, comments and text attributes like `title` are visible text, never image references.
const findLocalImages = (html: string) => {
  const images: Array<{ readonly start: number; readonly end: number; readonly path: string }> = [];
  const scan = (offset: number, source: string, inTag: boolean) => {
    for (const match of source.matchAll(LOCAL_IMAGE_PATTERN)) {
      const span = match.indices?.[2] ?? match.indices?.[3];
      if (!span) continue;
      const start = offset + span[0];
      const end = offset + span[1];
      const rawPath = html.slice(start, end);
      const path = inTag ? decodeHtmlAttribute(rawPath) : rawPath;
      if (path === rawPath || !isNetworkPath(path)) images.push({ start, end, path });
    }
  };
  // Inside SVG/MathML `<x/>` closes itself and `</svg>` ends an unclosed `title`. Script and style
  // still end only at their own close tag, since SVG script bodies may quote markup in CDATA.
  // One entry per open `<svg>`/`<math>`, with the HTML integration point open in it, if any.
  const foreignRoots: Array<{ readonly root: string; htmlIn?: string | undefined }> = [];
  const tokens = new RegExp(HTML_TOKEN);
  for (let token = tokens.exec(html); token; token = tokens.exec(html)) {
    const [source, closing, rawName] = token;
    const name = rawName?.toLowerCase();
    if (!name) continue;
    const current = foreignRoots.at(-1);
    if (closing) {
      if (FOREIGN_ELEMENT.test(name)) foreignRoots.pop();
      else if (current?.htmlIn === name) current.htmlIn = undefined;
      continue;
    }
    scan(token.index, blankPlainTextAttrs(source), true);
    // Unquoted values keep a trailing `/` (`data-base=/assets/>`), so drop attributes first.
    const selfClosing = source.replace(HTML_TAG_ATTR, "").endsWith("/>");
    const foreign = current !== undefined && current.htmlIn === undefined;
    if (FOREIGN_ELEMENT.test(name)) {
      // An `<svg>` directly inside `<math>` stays MathML, and the reverse.
      if (!selfClosing) foreignRoots.push({ root: foreign ? current.root : name });
      continue;
    }
    if (foreign && !selfClosing && HTML_INTEGRATION_POINT.test(`${current.root} ${name}`)) {
      current.htmlIn = name;
      continue;
    }
    if (!foreign && name === "plaintext") break;
    const code = CODE_ELEMENT.test(name);
    if ((!code && !TEXT_ELEMENT.test(name)) || (foreign && selfClosing)) continue;
    const bodyStart = token.index + source.length;
    const close = new RegExp(
      String.raw`</(${name}${foreign && !code ? "|svg|math" : ""})(?=[\s/>])${HTML_TAG_END}`,
      "gi",
    );
    close.lastIndex = bodyStart;
    const end = close.exec(html);
    const bodyEnd = end?.index ?? html.length;
    if (code) scan(bodyStart, html.slice(bodyStart, bodyEnd), false);
    tokens.lastIndex = end?.[1]!.toLowerCase() === name ? bodyEnd + end[0].length : bodyEnd;
  }
  return images;
};

// Inside a JS string literal a Windows path's backslashes are escaped.
const filePathFor = (reference: string) => {
  const local = /^file:\/\/\/[a-z]:[\\/]/i.test(reference)
    ? reference.slice("file:///".length)
    : /^file:\/\/\/(?![\\/])/i.test(reference)
      ? reference.slice("file://".length)
      : reference;
  return /^[a-z]:/i.test(local) ? local.replaceAll("\\\\", "\\") : local;
};

// A file: URL means its decoded path; a raw path tries itself before its decoded form.
const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  if (/^file:/i.test(literal)) return [];
  const decoded = safeDecodeURIComponent(literal);
  const candidates = /^file:/i.test(reference) ? [decoded, literal] : [literal, decoded];
  return [...new Set(candidates)].filter(
    (candidate) => !candidate.includes("\0") && !isNetworkPath(candidate),
  );
};

const dataUriPrefix = (path: string) =>
  `data:${IMAGE_MIME_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"};base64,`;

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

// Validate bytes, not filenames, so renamed files or symlinks cannot inline secrets.
const isImageBytes = (bytes: Uint8Array) => {
  const head = latin1(bytes, 0, 12);
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
};

const after = (text: string, token: string, from: number) => {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
};

const hasSvgRoot = (text: string) => {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    // XML names are case-sensitive, and only these characters can end one here.
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
};

const afterDoctype = (text: string, from: number) => {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
};

const inlineLocalImages = Effect.fn("HtmlRender.inlineLocalImages")(function* (
  html: string,
  isServerInternalPath: Effect.Success<typeof makeIsServerInternalPath>,
  localImageRoot: Effect.Effect<string | null> | undefined,
  worktreeExclusion: Effect.Success<typeof makeManagedWorktreeFileExclusion>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platformPath = yield* Path.Path;
  const references = findLocalImages(html);
  if (references.length === 0) return { html, missing: [] };
  const denied = new HtmlRenderLocalImageAccessError();
  const requestedRoot = localImageRoot === undefined ? null : yield* localImageRoot;
  const root =
    requestedRoot !== null &&
    platformPath.isAbsolute(requestedRoot) &&
    !isNetworkPath(requestedRoot)
      ? yield* fileSystem.realPath(requestedRoot).pipe(Effect.orElseSucceed(() => null))
      : null;
  if (localImageRoot !== undefined && root === null) return yield* denied;
  const excludesWorktree = root === null ? null : yield* worktreeExclusion;
  const files = yield* Effect.forEach(
    [...new Set(references.map((reference) => reference.path))],
    (path) =>
      Effect.gen(function* () {
        for (const requested of filePathCandidatesFor(path)) {
          if (!platformPath.isAbsolute(requested)) continue;
          if (
            root !== null &&
            (requestedRoot === null || !isWithinRoot(platformPath, requested, requestedRoot)) &&
            !isWithinRoot(platformPath, requested, root)
          )
            return yield* denied;
          const allowed = yield* assertNotStockT3Home(requested).pipe(Effect.option);
          if (Option.isNone(allowed)) continue;
          const resolved = yield* fileSystem.realPath(requested).pipe(Effect.option);
          if (Option.isNone(resolved)) continue;
          const canonical = resolved.value;
          if (
            root !== null &&
            (!isWithinRoot(platformPath, canonical, root) || excludesWorktree?.(canonical, root))
          )
            return yield* denied;
          if (yield* isServerInternalPath(canonical)) continue;
          const info = yield* openMediaFile(canonical, undefined, root === null).pipe(
            Effect.map((file) => file?.info),
            Effect.orElseSucceed(() => undefined),
            Effect.scoped,
          );
          if (!info) continue;
          if (root !== null && info.nlink !== 1n) return yield* denied;
          return {
            path,
            canonical,
            size: Number(info.size),
            device: info.dev.toString(),
            inode: info.ino.toString(),
          };
        }
        return { path };
      }),
    { concurrency: 8 },
  );
  const oversized = files.find((file) => file.size !== undefined && file.size > MAX_IMAGE_BYTES);
  if (oversized?.size !== undefined) {
    return yield* new HtmlRenderImageTooLargeError({
      path: oversized.path,
      sizeBytes: oversized.size,
    });
  }
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const pageBytes = references.reduce((total, reference) => {
    const size = sizes.get(reference.path);
    return size === undefined
      ? total
      : total +
          dataUriPrefix(reference.path).length +
          Math.ceil(size / 3) * 4 -
          Buffer.byteLength(html.slice(reference.start, reference.end));
  }, Buffer.byteLength(html));
  if (pageBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: pageBytes });
  }
  // Files can grow after stat; bound each read and stop when accumulated images cannot fit.
  let readBytes = 0;
  const images = yield* Effect.forEach(
    files.filter((file) => file.canonical !== undefined),
    (file) =>
      Effect.gen(function* () {
        const read = yield* openMediaFile(file.canonical, file, root === null).pipe(
          Effect.orElseSucceed(() => null),
          Effect.flatMap((opened) => {
            if (opened === null) return Effect.succeedNone;
            if (root !== null && opened.info.nlink !== 1n) return Effect.fail(denied);
            const stream = streamMediaFile(opened, 0n, BigInt(MAX_IMAGE_BYTES + 1));
            return stream === null
              ? Effect.succeedNone
              : Stream.mkUint8Array(stream).pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
          }),
          Effect.scoped,
        );
        if (Option.isNone(read) || !isImageBytes(read.value)) return [];
        const bytes = read.value;
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          return yield* new HtmlRenderImageTooLargeError({
            path: file.path,
            sizeBytes: bytes.byteLength,
          });
        }
        readBytes += Math.ceil(bytes.byteLength / 3) * 4;
        if (readBytes > MAX_PAGE_BYTES) {
          return yield* new HtmlRenderPageTooLargeError({ sizeBytes: readBytes });
        }
        return [{ path: file.path, bytes }];
      }),
    { concurrency: 4 },
  ).pipe(Effect.map((entries) => entries.flat()));
  const dataUris = new Map(
    images.map(
      (image) =>
        [
          image.path,
          dataUriPrefix(image.path) + Buffer.from(image.bytes).toString("base64"),
        ] as const,
    ),
  );
  const parts: Array<string> = [];
  let cursor = 0;
  let inlinedBytes = Buffer.byteLength(html);
  for (const reference of references) {
    const dataUri = dataUris.get(reference.path);
    if (dataUri === undefined) continue;
    inlinedBytes += dataUri.length - Buffer.byteLength(html.slice(reference.start, reference.end));
    parts.push(html.slice(cursor, reference.start), dataUri);
    cursor = reference.end;
  }
  parts.push(html.slice(cursor));
  if (inlinedBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: inlinedBytes });
  }
  return {
    html: parts.join(""),
    missing: files.filter((file) => !dataUris.has(file.path)).map((file) => file.path),
  };
});

const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1_600;
const MAX_CONCURRENT_CAPTURES = 2;
const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const worktreeExclusion = yield* makeManagedWorktreeFileExclusion;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const captures = yield* Semaphore.make(MAX_CONCURRENT_CAPTURES);
  const pool = yield* WarmChromePool.make();
  // Keep Chrome sandboxed unless explicitly disabled; root must opt out to run.
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  // ServerBrowser clears this directory at startup, before any render can use it.
  const launchersDir = path.join(config.stateDir, "server-browser", "launchers");
  const { diagnose } = yield* PreviewBrowserHost.makeLaunchDiagnosis(config.baseDir);

  const launching = <A>(
    executable: string,
    run: Effect.Effect<A, HeadlessChrome.HtmlRenderBrowserError>,
  ) =>
    captures.withPermit(
      run.pipe(
        Effect.catchTags({
          HtmlRenderBrowserError: (error) =>
            error.output === undefined
              ? Effect.fail(error)
              : diagnose(executable, error.output).pipe(
                  Effect.flatMap((hostError) => Effect.fail(hostError ?? error)),
                ),
        }),
      ),
    );

  const previewHeights = new Map<string, number>();
  const digest = yield* Digest.Digest;
  const previewKey = Effect.fn("HtmlRender.previewKey")(function* (
    threadId: ThreadId,
    html: string,
    width: number,
    appearance: ThemeAppearance,
  ) {
    const hash = yield* digest
      .digestHex(Digest.sha256, new TextEncoder().encode(html))
      .pipe(Effect.orDie);
    return `${threadId}:${hash}:${width}:${appearance}`;
  });

  const readPageFile = Effect.fn("HtmlRender.readPageFile")(function* (
    filePath: string,
    localImageRoot: HtmlRenderSource["localImageRoot"],
  ) {
    const unreadable = new HtmlRenderFileError({ path: filePath });
    const [primary, fallback] = filePathCandidatesFor(filePath).filter((candidate) =>
      path.isAbsolute(candidate),
    );
    if (primary === undefined) return yield* unreadable;
    const denied = new HtmlRenderLocalImageAccessError();
    const requestedRoot = localImageRoot === undefined ? null : yield* localImageRoot;
    const root =
      requestedRoot !== null && path.isAbsolute(requestedRoot) && !isNetworkPath(requestedRoot)
        ? yield* fileSystem.realPath(requestedRoot).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (localImageRoot !== undefined && root === null) return yield* denied;
    const resolvePage = Effect.fnUntraced(function* (candidate: string) {
      if (
        root !== null &&
        (requestedRoot === null || !isWithinRoot(path, candidate, requestedRoot)) &&
        !isWithinRoot(path, candidate, root)
      )
        return yield* denied;
      yield* assertNotStockT3Home(candidate).pipe(
        Effect.mapError((cause) => new HtmlRenderFileError({ path: filePath, cause })),
      );
      return yield* fileSystem
        .realPath(candidate)
        .pipe(
          Effect.mapError((cause) =>
            cause.reason._tag === "NotFound"
              ? new HtmlRenderFileNotFoundError({ path: filePath, cause })
              : new HtmlRenderFileError({ path: filePath, cause }),
          ),
        );
    });
    const realPath = yield* resolvePage(primary).pipe(
      Effect.catchTags({
        HtmlRenderFileNotFoundError: (error) =>
          fallback === undefined ? Effect.fail(error) : resolvePage(fallback),
      }),
    );
    if (
      root !== null &&
      (!isWithinRoot(path, realPath, root) || (yield* worktreeExclusion)(realPath, root))
    )
      return yield* denied;
    if (!HTML_FILE_EXTENSION.test(realPath) || (yield* isServerInternalPath(realPath))) {
      return yield* unreadable;
    }
    // Open without following links and recheck the path, so a link or FIFO swapped in is refused.
    const html = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openMediaFile(realPath, undefined, true).pipe(
          Effect.mapError((cause) => new HtmlRenderFileError({ path: filePath, cause })),
        );
        if (file === null) return yield* unreadable;
        if (file.info.size > BigInt(MAX_PAGE_BYTES)) {
          return yield* new HtmlRenderFileTooLargeError({
            path: filePath,
            sizeBytes: Number(file.info.size),
          });
        }
        // One read may return fewer bytes, so fill up to the checked size; growth past it is ignored.
        return yield* Effect.tryPromise({
          try: async () => {
            const buffer = Buffer.alloc(Number(file.info.size));
            let filled = 0;
            while (filled < buffer.length) {
              const { bytesRead } = await file.handle.read(buffer, filled, buffer.length - filled);
              if (bytesRead === 0) break;
              filled += bytesRead;
            }
            return buffer.toString("utf8", 0, filled);
          },
          catch: (cause) => new HtmlRenderFileError({ path: filePath, cause }),
        });
      }),
    );
    return HTML_DOCUMENT_START.test(html) ? html : yield* unreadable;
  });

  const readSource = (input: HtmlRenderSource) =>
    "path" in input ? readPageFile(input.path, input.localImageRoot) : Effect.succeed(input.html);

  // The bootstrap goes in first so its head scan never runs over inlined image data.
  const inline = (html: string, localImageRoot: Effect.Effect<string | null> | undefined) =>
    inlineLocalImages(
      injectHtmlRenderBootstrap(html),
      isServerInternalPath,
      localImageRoot,
      worktreeExclusion,
    ).pipe(Effect.provideContext(services));

  const prepare = Effect.fn("HtmlRender.prepare")(function* (
    html: string,
    localImageRoot?: Effect.Effect<string | null>,
  ) {
    yield* rejectViewportHeight(html);
    const inlined = yield* inline(html, localImageRoot);
    if (inlined.missing.length > 0) {
      return yield* new HtmlRenderImagesNotFoundError({ paths: inlined.missing });
    }
    return inlined.html;
  });

  const publish = Effect.fn("HtmlRender.publish")(function* (
    input: HtmlRenderSource & {
      readonly threadId: ThreadId;
      readonly title: string;
      readonly height?: number | undefined;
    },
  ) {
    const source = yield* readSource(input);
    const html = yield* prepare(source, input.localImageRoot);
    // The `-html` id suffix makes the asset route serve it as a sandboxed text/html document.
    const attachmentId = createAttachmentId(input.threadId, "html");
    const filePath =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${attachmentId}.html`,
          });
    if (attachmentId === null || filePath === null) {
      return yield* new HtmlRenderStoreError({ cause: new Error("Invalid thread id.") });
    }
    yield* assertNotStockT3Home(filePath).pipe(
      Effect.mapError((cause) => new HtmlRenderStoreError({ cause })),
    );
    const baseReference: HtmlRenderReference = {
      attachmentId,
      title: input.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
      height: clampHtmlRenderHeight(
        input.height ??
          previewHeights.get(
            yield* previewKey(input.threadId, html, HTML_RENDER_COLUMN_WIDTH, "dark"),
          ) ??
          360,
      ),
    };
    return yield* fileSystem.writeFileString(filePath, html).pipe(
      Effect.mapError((cause) => new HtmlRenderStoreError({ cause })),
      Effect.uninterruptible,
      Effect.andThen(
        mcpSessions.recordHtmlRender(
          input.threadId,
          {
            html: source,
            path: "path" in input ? input.path : undefined,
            title: input.title,
            height: input.height,
          },
          baseReference,
        ),
      ),
      Effect.as(baseReference),
      // An interrupted publish must leave neither an attachment nor a recoverable reference.
      Effect.onError(() =>
        Effect.all(
          [
            fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore),
            mcpSessions.takeHtmlRender(input.threadId, input, baseReference).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
      ),
    );
  });

  const preview = Effect.fn("HtmlRender.preview")(function* (
    input: HtmlRenderSource & {
      readonly threadId?: ThreadId | undefined;
      readonly width?: number | undefined;
      readonly appearance?: ThemeAppearance | undefined;
    },
  ) {
    const width = Math.min(
      MAX_PREVIEW_WIDTH,
      Math.max(MIN_PREVIEW_WIDTH, Math.round(input.width ?? HTML_RENDER_COLUMN_WIDTH)),
    );
    const appearance = input.appearance ?? "dark";
    const source = yield* readSource(input);
    yield* rejectViewportHeight(source);
    const inlined = yield* inline(source, input.localImageRoot);
    const executable = yield* previewBrowser.executable;
    const theme = htmlRenderTheme(
      appearance === "light" ? HOBOTNICA_LIGHT_THEME_COLORS : HOBOTNICA_DARK_THEME_COLORS,
      appearance,
      HTML_RENDER_MEASURE_FONTS,
    );
    yield* assertNotStockT3Home(launchersDir).pipe(
      Effect.mapError(
        (cause) =>
          new HeadlessChrome.HtmlRenderBrowserError({
            reason: "its launcher directory is not allowed",
            cause,
          }),
      ),
    );
    const screenshot = yield* launching(
      executable,
      pool.withBrowser({ executable, noSandbox, launchersDir }, (browser) =>
        browser.capture({
          html: inlined.html,
          width,
          urlFragment: htmlRenderThemeFragment(theme),
          appearance,
        }),
      ),
    );
    if (input.threadId !== undefined) {
      const key = yield* previewKey(input.threadId, inlined.html, width, appearance);
      previewHeights.delete(key);
      previewHeights.set(key, screenshot.contentHeight);
      if (previewHeights.size > 32) {
        const oldest = previewHeights.keys().next();
        if (!oldest.done) previewHeights.delete(oldest.value);
      }
    }
    return {
      ...screenshot,
      width,
      ...(inlined.missing.length === 0 ? {} : { missingImages: inlined.missing }),
    } satisfies HtmlPreview;
  });

  return HtmlRender.of({ prepare, publish, preview });
});

export const layer = Layer.effect(HtmlRender, make).pipe(Layer.provide(Digest.layerWebCrypto));

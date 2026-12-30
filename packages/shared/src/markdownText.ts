/**
 * Lean CommonMark + GFM extraction facade for server chat-markdown consumers: readable thread
 * search text, conservative image-source allowlisting, and fenced code ranges. Use `markdownLinks`
 * for link/path classification and resolution.
 */
import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import {
  collectFootnotes,
  createDefinitions,
  lastMarkdownBlock,
  markdownCodeBlocks,
  parseMarkdownBlocks,
  type MarkdownCodeBlock,
} from "./markdownBlocks.ts";
import {
  decodeEntities,
  type DirectiveBracketCache,
  type MarkdownNode,
  type MarkdownTreeOptions,
  readDirective,
  text,
  unescapeString,
} from "./markdownEntities.ts";
import {
  chatMarkdownImageSource,
  type ChatMarkdownImageProperties,
  preserveBareAnchorPlaceholders,
  reparseRaw,
  sanitize,
} from "./markdownHtmlSanitize.ts";
import { blockNodes, footnoteSection, type TreeState, wrap } from "./markdownInline.ts";
import { isWindowsAbsolutePath } from "./path.ts";

export {
  chatMarkdownImageSource,
  lastMarkdownBlock,
  markdownCodeBlocks,
  type ChatMarkdownImageProperties,
  type MarkdownCodeBlock,
  type MarkdownNode,
  type MarkdownTreeOptions,
};

/**
 * Extraction-only server AST for chat markdown (thread search text and image-source extraction).
 * Never serialize this tree to browser HTML; cockpit rendering uses its own DOMPurify sanitizer.
 */
export function markdownTree(markdown: string, options: MarkdownTreeOptions = {}): MarkdownNode {
  const definitions = createDefinitions();
  const blocks = collectFootnotes(parseMarkdownBlocks(markdown, definitions), definitions);
  const state: TreeState = { options, definitions };
  const children = wrap(blocks.flatMap((block) => blockNodes(block, state)));
  const footnotes = footnoteSection(state);
  if (footnotes) children.push(text("\n"), footnotes);
  const root: MarkdownNode = { type: "root", children };
  if (options.html) {
    preserveBareAnchorPlaceholders(root);
    reparseRaw(root, { closed: new WeakSet() });
    root.children = sanitize(root.children!);
  }
  return root;
}

/**
 * Every image source a reply shows: each image's fallback and its `<picture>` theme variants,
 * so images are available to all viewers. Code, comments, templates, and scripts show none.
 */
export function chatMarkdownImageSources(markdown: string): Array<string> {
  const sources: Array<string> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "element" && node.tagName === "img") {
      const properties = node.properties as ChatMarkdownImageProperties | undefined;
      const fallback = chatMarkdownImageSource(properties);
      if (fallback) sources.push(fallback.classifiedSrc);
      for (const theme of ["dark", "light"] as const) {
        if (typeof properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"] !== "string")
          continue;
        const source = chatMarkdownImageSource(properties, theme);
        if (source) sources.push(source.classifiedSrc);
      }
    }
    node.children?.forEach(visit);
  };
  visit(markdownTree(markdown, { html: true }));
  return sources;
}

/** Reads a destination from `extractMarkdownLinkHrefsForTest` as the markdown parser does. */
export function decodeMarkdownLinkEscapesForTest(href: string): string {
  if (isWindowsAbsolutePath(href)) return decodeEntities(href);
  return href.includes("&") ? unescapeString(href) : href.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

const FILE_CITATION = ":codex-file-citation";

/** Codex inline file-citation directives as the markdown links they expand to. */
export function renderCodexInlineDirectivesAsMarkdownForTest(markdown: string): string {
  if (!markdown.includes(FILE_CITATION)) return markdown;
  const code = markdownCodeBlocks(markdown);
  let rendered = "";
  let cursor = 0;
  let linkDepth = 0;
  let nextCode = 0;
  let noClosingBacktickRun: Set<number> | undefined;
  const directiveBrackets: DirectiveBracketCache = { noClosingBracketFrom: Infinity };
  for (let index = 0; index < markdown.length; index++) {
    const character = markdown[index]!;
    // Ranges arrive in source order and the scan only moves forward.
    while (nextCode < code.length && code[nextCode]!.end <= index) nextCode++;
    const block = code[nextCode];
    if (block && index >= block.start) {
      linkDepth = 0;
      index = block.end - 1;
      continue;
    }
    if (character === "\n" || character === "\r") {
      let nextLine = character === "\r" && markdown[index + 1] === "\n" ? index + 2 : index + 1;
      while (markdown[nextLine] === " " || markdown[nextLine] === "\t") nextLine++;
      if (markdown[nextLine] === "\n" || markdown[nextLine] === "\r") linkDepth = 0;
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === "`") {
      let runEnd = index + 1;
      while (markdown[runEnd] === "`") runEnd++;
      const runLength = runEnd - index;
      let close = -1;
      if (!noClosingBacktickRun?.has(runLength)) {
        let search = runEnd;
        while (search < markdown.length) {
          const next = markdown.indexOf("`", search);
          if (next < 0) break;
          let closeEnd = next + 1;
          while (markdown[closeEnd] === "`") closeEnd++;
          if (closeEnd - next === runLength) {
            close = next;
            break;
          }
          search = closeEnd;
        }
        if (close < 0) (noClosingBacktickRun ??= new Set()).add(runLength);
      }
      index = (close < 0 ? index : close) + runLength - 1;
      continue;
    }
    if (character === "[") linkDepth++;
    else if (character === "]") linkDepth = Math.max(0, linkDepth - 1);
    if (character !== ":" || markdown[index - 1] === ":") continue;
    const citation = readDirective(markdown, index, FILE_CITATION, true, directiveBrackets);
    if (!citation) continue;
    const link = linkDepth === 0 ? resolveCodexFileCitationLink(citation.attributes) : null;
    if (link) {
      rendered += markdown.slice(cursor, index) + codexFileCitationMarkdown(link);
      cursor = citation.end;
    }
    index = citation.end - 1;
  }
  return rendered + markdown.slice(cursor);
}

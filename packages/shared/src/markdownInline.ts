import { resolveCodexArtifactTemplate } from "./codexArtifactTemplates.ts";
import { resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import type { Block, Definitions } from "./markdownBlocks.ts";
import {
  ASCII_PUNCTUATION,
  type DirectiveBracketCache,
  decodeEntities,
  element,
  MAX_BARE_DESTINATION_PAREN_DEPTH,
  type MarkdownNode,
  type MarkdownTreeOptions,
  normalizeLabel,
  normalizeUri,
  readDirective,
  readEntity,
  text,
  textContent,
  UNICODE_PUNCTUATION,
  UNICODE_WHITESPACE,
  unescapeString,
} from "./markdownEntities.ts";
import { createHtmlTokenMemo, isAsciiLetter, scanHtmlToken } from "./markdownHtmlSanitize.ts";
import { absoluteFilePathMatches } from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";

const FILE_CITATION = ":codex-file-citation";
const TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTE = `(?:[ \\t\\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \\t\\n]*=[ \\t\\n]*(?:[^"'=<>\`/\\x00-\\x20]+|'[^']*'|"[^"]*"))?)`;
const OPEN_TAG = `<${TAG_NAME}${ATTRIBUTE}*[ \\t\\n]*/?>`;
const CLOSE_TAG = `</${TAG_NAME}[ \\t\\n]*>`;
const INLINE_OPEN_OR_CLOSE_TAG = new RegExp(`${OPEN_TAG}|${CLOSE_TAG}`, "y");

interface InlineOptions {
  readonly singleTilde: boolean;
  readonly breaks: boolean;
}

interface Delimiter {
  readonly node: MarkdownNode;
  readonly character: string;
  readonly length: number;
  remaining: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
}

interface Bracket {
  readonly index: number;
  readonly image: boolean;
  readonly delimiters: number;
  readonly position: number;
  active: boolean;
}

function flanking(before: string, after: string) {
  const afterSpace = after === "" || UNICODE_WHITESPACE.test(after);
  const beforeSpace = before === "" || UNICODE_WHITESPACE.test(before);
  const afterPunctuation = UNICODE_PUNCTUATION.test(after);
  const beforePunctuation = UNICODE_PUNCTUATION.test(before);
  const left = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation);
  const right = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation);
  return { left, right, beforePunctuation, afterPunctuation };
}

/**
 * CommonMark's delimiter run matching. `below` links each delimiter to the nearest one under it
 * that may still open, a match unlinks the run between the pair, and `openersBottom` keeps a
 * failed scan from being repeated, so a paragraph's matching stays linear.
 */
function processEmphasis(delimiters: Delimiter[], bottom: number) {
  const below: number[] = [];
  for (let index = bottom; index < delimiters.length; index++) below.push(index - 1);
  const previous = (index: number) => below[index - bottom]!;
  const openersBottom = new Map<string, number>();
  for (let closerIndex = bottom; closerIndex < delimiters.length; closerIndex++) {
    const closer = delimiters[closerIndex]!;
    if (!closer.canClose || closer.remaining === 0) continue;
    const key =
      closer.character === "~"
        ? `~${closer.length}`
        : `${closer.character}${closer.length % 3}${closer.canOpen ? "o" : ""}`;
    const floor = openersBottom.get(key) ?? bottom - 1;
    let above = closerIndex;
    let openerIndex = previous(closerIndex);
    for (; openerIndex > floor; openerIndex = previous(openerIndex)) {
      const opener = delimiters[openerIndex]!;
      if (!opener.canOpen || opener.remaining === 0) {
        below[above - bottom] = previous(openerIndex);
        continue;
      }
      above = openerIndex;
      if (opener.character !== closer.character) continue;
      if (closer.character === "~") {
        if (opener.remaining === closer.remaining) break;
      } else if (
        !(
          (opener.canClose || closer.canOpen) &&
          (opener.length + closer.length) % 3 === 0 &&
          !(opener.length % 3 === 0 && closer.length % 3 === 0)
        )
      ) {
        break;
      }
    }
    if (openerIndex <= floor) {
      openersBottom.set(key, closerIndex - 1);
      continue;
    }
    const opener = delimiters[openerIndex]!;
    const used =
      closer.character === "~"
        ? closer.remaining
        : opener.remaining >= 2 && closer.remaining >= 2
          ? 2
          : 1;
    opener.remaining -= used;
    closer.remaining -= used;
    below[closerIndex - bottom] = opener.remaining > 0 ? openerIndex : previous(openerIndex);
    if (closer.remaining > 0) closerIndex -= 1;
  }
  for (let index = bottom; index < delimiters.length; index++) {
    const delimiter = delimiters[index]!;
    delimiter.node.value = delimiter.character.repeat(delimiter.remaining);
  }
  delimiters.length = bottom;
}

const RESOURCE_SPACE = /[ \t]*(?:(?:\r\n|\r|\n)[ \t]*)?/y;
const RESOURCE_ANGLE = /<((?:[^\\<>\r\n]|\\.)*)>/y;
const RESOURCE_TITLE = /(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\))/y;
const LABEL_PATTERN = /\[((?:[^\\[\]]|\\.){0,999})\]/y;

/** A link destination and optional title starting at `index` (just past `(`), or undefined. */
function readResource(source: string, index: number) {
  let cursor = index;
  const skipSpace = () => {
    RESOURCE_SPACE.lastIndex = cursor;
    const match = RESOURCE_SPACE.exec(source);
    if (match) cursor = RESOURCE_SPACE.lastIndex;
  };
  skipSpace();
  let raw = "";
  if (source[cursor] === "<") {
    RESOURCE_ANGLE.lastIndex = cursor;
    const end = RESOURCE_ANGLE.exec(source);
    if (!end) return undefined;
    raw = end[1]!;
    cursor = RESOURCE_ANGLE.lastIndex;
  } else {
    let depth = 0;
    const start = cursor;
    for (; cursor < source.length; cursor++) {
      const character = source[cursor]!;
      if (character === "\\" && ASCII_PUNCTUATION.test(source[cursor + 1] ?? "")) cursor++;
      else if (character === "(") {
        if (++depth > MAX_BARE_DESTINATION_PAREN_DEPTH) return undefined;
      } else if (character === ")") {
        if (depth === 0) break;
        depth--;
      } else if (/[\s\x00-\x1f]/.test(character)) break;
    }
    if (depth !== 0) return undefined;
    raw = source.slice(start, cursor);
  }
  const beforeTitle = cursor;
  skipSpace();
  let title: string | undefined;
  if (cursor > beforeTitle || source[cursor] === ")") {
    RESOURCE_TITLE.lastIndex = cursor;
    const titleMatch = cursor > beforeTitle ? RESOURCE_TITLE.exec(source) : null;
    if (titleMatch) {
      title = unescapeString(titleMatch[1] ?? titleMatch[2] ?? titleMatch[3] ?? "");
      cursor = RESOURCE_TITLE.lastIndex;
      skipSpace();
    }
  }
  if (source[cursor] !== ")") return undefined;
  const url = isWindowsAbsolutePath(raw) ? decodeEntities(raw) : unescapeString(raw);
  return { url, title, end: cursor + 1 };
}

function readLabel(source: string, index: number) {
  LABEL_PATTERN.lastIndex = index;
  const match = LABEL_PATTERN.exec(source);
  return match ? { label: match[1]!, end: LABEL_PATTERN.lastIndex } : undefined;
}

// Punctuation from CJK Symbols and Punctuation, Halfwidth and Fullwidth Forms, and Arabic script.
const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;
const AUTOLINK_SCHEME = /(?:https?:\/\/|www\.)/iy;
const DOMAIN = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/uy;
const AUTOLINK_BODY_IN_BRACKETS = /[^\s<\]]*/y;
const AUTOLINK_BODY_PLAIN = /[^\s<]*/y;

/** GFM's bare `http(s)://` and `www.` links, which run to whitespace less trailing punctuation. */
function readAutolinkLiteral(source: string, index: number, inBrackets: boolean) {
  AUTOLINK_SCHEME.lastIndex = index;
  const scheme = AUTOLINK_SCHEME.exec(source)?.[0];
  if (!scheme) return undefined;
  const bodyStart = index + scheme.length;
  DOMAIN.lastIndex = bodyStart;
  const domain = DOMAIN.exec(source)?.[0];
  if (!domain) return undefined;
  const labels = domain.split(".");
  if (labels.slice(-2).some((label) => label.includes("_"))) return undefined;
  const bodyPattern = inBrackets ? AUTOLINK_BODY_IN_BRACKETS : AUTOLINK_BODY_PLAIN;
  bodyPattern.lastIndex = bodyStart;
  let label = scheme + bodyPattern.exec(source)![0];
  const punctuation = label.search(/[^!-~]/u);
  if (punctuation > 0 && SCRIPT_PUNCTUATION.test(label.charAt(punctuation))) {
    label = label.slice(0, punctuation);
  }
  // One backward pass: trailing punctuation, a trailing entity, or an unbalanced `)` each end it.
  let open = 0;
  let close = 0;
  for (const character of label) {
    if (character === "(") open++;
    else if (character === ")") close++;
  }
  let end = label.length;
  for (;;) {
    const last = label[end - 1];
    if (last !== undefined && "?!.,:*_~".includes(last)) end--;
    else if (last === ")" && close > open) {
      end--;
      close--;
    } else if (last === ";") {
      let start = end - 1;
      while (start > 0 && /[A-Za-z0-9]/.test(label[start - 1]!)) start--;
      if (start === end - 1 || label[start - 1] !== "&") break;
      end = start - 1;
    } else break;
  }
  label = label.slice(0, end);
  if (label.length <= scheme.length) return undefined;
  return { label, href: /^www\./i.test(label) ? `http://${label}` : label };
}

const AUTOLINK_TAG = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\x00-\x20]*)>/y;
const EMAIL_TAG =
  /<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;
const FOOTNOTE_REF = /\[\^([^\]\s]+)\]/y;
const DRIVE_PREFIX_WITH_SEP = /(?:^|\W)[A-Za-z]:[\\/]/;
const DRIVE_PREFIX_AT_END = /(?:^|\W)[A-Za-z]:$/;

/** Parses inline markdown into nodes; line endings stay in text unless `breaks` is set. */
function parseInline(
  source: string,
  options: InlineOptions,
  definitions: Definitions,
): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  const delimiters: Delimiter[] = [];
  const brackets: Bracket[] = [];
  const bufferChunks: string[] = [];
  let lineBuffer = "";
  let recentTail = "";
  let wordDriveLocked = false;
  let noMoreCommentClose = false;
  let noMorePiClose = false;
  let noMoreDeclClose = false;
  let noMoreCdataClose = false;
  let noMoreTagClose = false;
  let noClosingBacktickRun: Set<number> | undefined;
  const directiveBrackets: DirectiveBracketCache = { noClosingBracketFrom: Infinity };

  const appendBuffer = (chunk: string) => {
    if (chunk.length === 0) return;
    if (chunk.length === 1) {
      const ch = chunk;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || UNICODE_WHITESPACE.test(ch)) {
        wordDriveLocked = false;
      } else if (!wordDriveLocked && (ch === "/" || ch === "\\")) {
        if (DRIVE_PREFIX_AT_END.test(recentTail)) wordDriveLocked = true;
      }
      lineBuffer += ch;
      recentTail = recentTail.length < 3 ? recentTail + ch : recentTail.slice(1) + ch;
      return;
    }
    if (/\s/.test(chunk)) {
      wordDriveLocked = false;
      const lastWs = chunk.search(/\S*$/);
      if (lastWs < chunk.length && DRIVE_PREFIX_WITH_SEP.test(chunk.slice(lastWs))) {
        wordDriveLocked = true;
      }
    } else if (!wordDriveLocked && (chunk.includes("/") || chunk.includes("\\"))) {
      if (DRIVE_PREFIX_WITH_SEP.test(recentTail + chunk)) wordDriveLocked = true;
    }
    lineBuffer += chunk;
    recentTail = chunk.length >= 3 ? chunk.slice(-3) : (recentTail + chunk).slice(-3);
  };
  const isUnfinishedDrivePath = () => {
    if (wordDriveLocked) return true;
    if (recentTail.length < 2 || recentTail.at(-1) !== ":") return false;
    return DRIVE_PREFIX_AT_END.test(recentTail);
  };
  const flush = () => {
    if (lineBuffer.length > 0) {
      bufferChunks.push(lineBuffer);
      lineBuffer = "";
    }
    if (bufferChunks.length > 0) {
      nodes.push(text(bufferChunks.length === 1 ? bufferChunks[0]! : bufferChunks.join("")));
      bufferChunks.length = 0;
    }
    recentTail = "";
    wordDriveLocked = false;
  };
  const lineBreak = (hard: boolean, ending: string) => {
    let end = lineBuffer.length;
    while (end > 0) {
      const code = lineBuffer.charCodeAt(end - 1);
      if (code !== 32 && code !== 9) break;
      end -= 1;
    }
    if (end > 0) {
      bufferChunks.push(end < lineBuffer.length ? lineBuffer.slice(0, end) : lineBuffer);
    }
    lineBuffer = "";
    wordDriveLocked = false;
    if (hard || options.breaks) {
      flush();
      nodes.push(element("br"));
    } else {
      bufferChunks.push(ending);
      recentTail = ending;
    }
  };
  const readInlineHtmlAt = (at: number): string | undefined => {
    const next = source[at + 1];
    if (next === "!") {
      if (source.startsWith("<!--", at)) {
        if (source[at + 4] === ">") return source.slice(at, at + 5);
        if (source[at + 4] === "-" && source[at + 5] === ">") return source.slice(at, at + 6);
        if (noMoreCommentClose) return undefined;
        const close = source.indexOf("-->", at + 4);
        if (close < 0) {
          noMoreCommentClose = true;
          return undefined;
        }
        return source.slice(at, close + 3);
      }
      if (source.startsWith("<![CDATA[", at)) {
        if (noMoreCdataClose) return undefined;
        const close = source.indexOf("]]>", at + 9);
        if (close < 0) {
          noMoreCdataClose = true;
          return undefined;
        }
        return source.slice(at, close + 3);
      }
      if (isAsciiLetter(source.charCodeAt(at + 2))) {
        if (noMoreDeclClose) return undefined;
        const close = source.indexOf(">", at + 2);
        if (close < 0) {
          noMoreDeclClose = true;
          return undefined;
        }
        return source.slice(at, close + 1);
      }
      return undefined;
    }
    if (next === "?") {
      if (noMorePiClose) return undefined;
      const close = source.indexOf("?>", at + 2);
      if (close < 0) {
        noMorePiClose = true;
        return undefined;
      }
      return source.slice(at, close + 2);
    }
    if (noMoreTagClose) return undefined;
    if (source.indexOf(">", at + 1) < 0) {
      noMoreTagClose = true;
      return undefined;
    }
    INLINE_OPEN_OR_CLOSE_TAG.lastIndex = at;
    return INLINE_OPEN_OR_CLOSE_TAG.exec(source)?.[0];
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[index + 1];
      if (next === "\n" || next === "\r") {
        const ending = source.startsWith("\r\n", index + 1) ? "\r\n" : next;
        index += 1 + ending.length;
        lineBreak(true, ending);
        continue;
      }
      if (next !== undefined && ASCII_PUNCTUATION.test(next)) {
        appendBuffer(isUnfinishedDrivePath() ? `\\${next}` : next);
        index += 2;
        continue;
      }
      appendBuffer(character);
      index += 1;
      continue;
    }
    if (character === "\n" || character === "\r") {
      const hard =
        recentTail.length >= 2 &&
        recentTail.charCodeAt(recentTail.length - 1) === 32 &&
        recentTail.charCodeAt(recentTail.length - 2) === 32;
      const ending = source.startsWith("\r\n", index) ? "\r\n" : character;
      index += ending.length;
      while (source[index] === " " || source[index] === "\t") index++;
      lineBreak(hard, ending);
      continue;
    }
    if (character === "&") {
      const entity = readEntity(source, index);
      if (entity) {
        appendBuffer(entity[0]);
        index += entity[1];
        continue;
      }
    }
    if (character === "`") {
      let runEnd = index + 1;
      while (source[runEnd] === "`") runEnd++;
      const runLength = runEnd - index;
      let end = -1;
      if (!noClosingBacktickRun?.has(runLength)) {
        let search = runEnd;
        while (search < source.length) {
          const next = source.indexOf("`", search);
          if (next < 0) break;
          let closeEnd = next + 1;
          while (source[closeEnd] === "`") closeEnd++;
          if (closeEnd - next === runLength) {
            end = next;
            break;
          }
          search = closeEnd;
        }
        if (end < 0) (noClosingBacktickRun ??= new Set()).add(runLength);
      }
      if (end < 0) {
        appendBuffer(source.slice(index, runEnd));
        index = runEnd;
        continue;
      }
      let code = source.slice(runEnd, end).replace(/\r\n|\r|\n/g, " ");
      if (
        /^ .*[^ ].* $|^ [^ ] $/s.test(code) ||
        (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
      ) {
        code = code.slice(1, -1);
      }
      flush();
      nodes.push(element("code", { dataInlineCode: "" }, [text(code)]));
      index = end + runLength;
      continue;
    }
    if (character === "<") {
      AUTOLINK_TAG.lastIndex = index;
      const autolink = AUTOLINK_TAG.exec(source);
      EMAIL_TAG.lastIndex = index;
      const email = autolink ? null : EMAIL_TAG.exec(source);
      if (autolink || email) {
        flush();
        const match = (autolink ?? email)!;
        const value = match[1]!;
        nodes.push(
          element("a", { href: normalizeUri(autolink ? value : `mailto:${value}`) }, [text(value)]),
        );
        index += match[0].length;
        continue;
      }
      const html = readInlineHtmlAt(index);
      if (html !== undefined) {
        flush();
        nodes.push({ type: "raw", value: html });
        index += html.length;
        continue;
      }
    }
    const previous = source[index - 1] ?? "";
    if (
      /[hH]/.test(character)
        ? !/[A-Za-z]/.test(previous)
        : /[wW]/.test(character) && /^$|[\s*_~(]/.test(previous)
    ) {
      const literal = readAutolinkLiteral(source, index, brackets.length > 0);
      if (literal) {
        flush();
        nodes.push(element("a", { href: normalizeUri(literal.href) }, [text(literal.label)]));
        index += literal.label.length;
        continue;
      }
    }
    if (character === ":" && source[index - 1] !== ":") {
      const citation = readDirective(source, index, FILE_CITATION, true, directiveBrackets);
      if (citation) {
        flush();
        const raw = source.slice(index, citation.end);
        const link = resolveCodexFileCitationLink(citation.attributes);
        nodes.push(
          link
            ? element("a", { href: linkHref(link.href), dataCitation: raw }, [text(link.label)])
            : text(raw),
        );
        index = citation.end;
        continue;
      }
    }
    if (character === "*" || character === "_" || character === "~") {
      let runEnd = index + 1;
      while (source[runEnd] === character) runEnd++;
      const run = source.slice(index, runEnd);
      const before =
        index > 0 ? Array.from(source.slice(Math.max(0, index - 2), index)).at(-1)! : "";
      const after = Array.from(source.slice(index + run.length, index + run.length + 2))[0] ?? "";
      const { left, right, beforePunctuation, afterPunctuation } = flanking(before, after);
      let canOpen = left;
      let canClose = right;
      if (character === "_") {
        canOpen = left && (!right || beforePunctuation);
        canClose = right && (!left || afterPunctuation);
      }
      const tildeOk =
        character !== "~" || run.length === 2 || (run.length === 1 && options.singleTilde);
      flush();
      const node = text(run);
      nodes.push(node);
      if (tildeOk && (canOpen || canClose)) {
        delimiters.push({
          node,
          character,
          length: run.length,
          remaining: run.length,
          canOpen,
          canClose,
        });
      }
      index += run.length;
      continue;
    }
    let footnote: RegExpExecArray | null = null;
    if (character === "[") {
      FOOTNOTE_REF.lastIndex = index;
      footnote = FOOTNOTE_REF.exec(source);
    }
    const footnoteLabel = footnote ? normalizeLabel(footnote[1]!) : undefined;
    if (footnote && footnoteLabel && definitions.footnotes.has(footnoteLabel)) {
      flush();
      if (!definitions.footnoteOrder.includes(footnoteLabel))
        definitions.footnoteOrder.push(footnoteLabel);
      const number = String(definitions.footnoteOrder.indexOf(footnoteLabel) + 1);
      nodes.push(
        element("sup", {}, [
          element("a", { href: `#user-content-fn-${footnote[1]}` }, [text(number)]),
        ]),
      );
      index += footnote[0].length;
      continue;
    }
    if (character === "[" || (character === "!" && source[index + 1] === "[")) {
      flush();
      const image = character === "!";
      const value = image ? "![" : "[";
      nodes.push(text(value));
      brackets.push({
        index: nodes.length - 1,
        image,
        delimiters: delimiters.length,
        position: index + value.length,
        active: true,
      });
      index += value.length;
      continue;
    }
    if (character === "]") {
      flush();
      const opener = brackets.pop();
      if (!opener || !opener.active) {
        appendBuffer("]");
        index += 1;
        continue;
      }
      const labelText = source.slice(opener.position, index);
      let target: { url: string; title?: string | undefined; end: number } | undefined;
      if (source[index + 1] === "(") target = readResource(source, index + 2);
      if (!target) {
        const reference = readLabel(source, index + 1);
        const key = reference && reference.label.trim() !== "" ? reference.label : labelText;
        const definition =
          labelText.startsWith("^") && !reference
            ? undefined
            : definitions.links.get(normalizeLabel(key));
        if (
          definition &&
          (!reference || reference.label.trim() !== "" || labelText.trim() !== "")
        ) {
          target = { ...definition, end: reference ? reference.end : index + 1 };
        }
      }
      if (!target) {
        appendBuffer("]");
        index += 1;
        continue;
      }
      processEmphasis(delimiters, opener.delimiters);
      const children = mergeText(nodes.splice(opener.index + 1));
      nodes.pop();
      if (opener.image) {
        nodes.push(
          element("img", {
            src: normalizeUri(target.url),
            alt: textContent(children),
            ...(target.title === undefined ? {} : { title: target.title }),
          }),
        );
      } else {
        nodes.push(element("a", { href: linkHref(target.url) }, children.map(insideLink)));
        for (const earlier of brackets) if (!earlier.image) earlier.active = false;
      }
      index = target.end;
      continue;
    }
    appendBuffer(character);
    index += 1;
  }
  flush();
  processEmphasis(delimiters, 0);
  return mergeText(nodes);
}

/** A link's href; a drive path becomes the file URL the renderer resolves. */
const linkHref = (url: string) =>
  normalizeUri(/^[A-Za-z]:[\\/]/.test(url) ? `file:///${url.replaceAll("\\", "/")}` : url);

/** Inside a link, code is not a file chip and a citation reads as written. */
function insideLink(node: MarkdownNode): MarkdownNode {
  if (node.tagName === "a" && typeof node.properties?.dataCitation === "string") {
    return text(node.properties.dataCitation);
  }
  if (node.tagName === "code") delete node.properties?.dataInlineCode;
  if (node.children) node.children = node.children.map(insideLink);
  return node;
}

function mergeText(nodes: MarkdownNode[]): MarkdownNode[] {
  const merged: MarkdownNode[] = [];
  for (const node of nodes) {
    const last = merged.at(-1);
    if (node.type === "text" && node.properties === undefined) {
      if (node.value === "") continue;
      if (last?.type === "text" && last.properties === undefined) {
        last.value += node.value!;
        continue;
      }
    }
    merged.push(node);
  }
  return merged;
}

/** Bare absolute file paths in prose link to the file, outside links and raw anchors. */
function linkAbsoluteFilePaths(nodes: MarkdownNode[], state = { rawAnchors: 0 }): MarkdownNode[] {
  return nodes.flatMap((node): MarkdownNode[] => {
    if (node.type === "raw") {
      const value = node.value ?? "";
      const memo = createHtmlTokenMemo(value);
      let offset = 0;
      for (;;) {
        const token = scanHtmlToken(value, offset, memo);
        if (!token) break;
        offset = token.end;
        if (token.kind === "open" && token.tagName === "a" && !token.selfClosing) {
          state.rawAnchors += 1;
        } else if (token.kind === "close" && token.tagName === "a") {
          state.rawAnchors = Math.max(0, state.rawAnchors - 1);
        }
      }
      return [node];
    }
    if (node.type === "element") {
      if (node.tagName !== "a" && node.tagName !== "code" && node.children) {
        node.children = linkAbsoluteFilePaths(node.children, state);
      }
      return [node];
    }
    if (state.rawAnchors > 0 || node.properties !== undefined || !node.value) return [node];
    const parts: MarkdownNode[] = [];
    let offset = 0;
    for (const { index, path } of absoluteFilePathMatches(node.value)) {
      if (index > offset) parts.push(text(node.value.slice(offset, index)));
      parts.push(element("a", { href: normalizeUri(path) }, [text(path)]));
      offset = index + path.length;
    }
    if (offset === 0) return [node];
    if (offset < node.value.length) parts.push(text(node.value.slice(offset)));
    return parts;
  });
}

const isBreak = (node: MarkdownNode | undefined) => node?.tagName === "br";
const trimLines = (value: string) => value.replace(/[ \t]*(\r\n|\r|\n)[ \t]*/g, "$1");

function inlineNodes(source: string, options: InlineOptions, definitions: Definitions) {
  let nodes = parseInline(source, options, definitions);
  nodes = linkAbsoluteFilePaths(nodes);
  // A break renders as `<br>` and a line ending.
  nodes = nodes.flatMap((node) => (isBreak(node) ? [node, text("\n")] : [node]));
  return mergeText(
    nodes.map((node) => (node.type === "text" ? text(trimLines(node.value ?? "")) : node)),
  );
}

const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;

export function wrap(nodes: MarkdownNode[], loose = false): MarkdownNode[] {
  const result: MarkdownNode[] = loose ? [text("\n")] : [];
  nodes.forEach((node, index) => {
    if (index > 0) result.push(text("\n"));
    result.push(node);
  });
  if (loose && nodes.length > 0) result.push(text("\n"));
  return result;
}

export interface TreeState {
  readonly options: MarkdownTreeOptions;
  readonly definitions: Definitions;
}

function paragraphNodes(block: Extract<Block, { kind: "paragraph" }>, state: TreeState) {
  const source = block.lines
    .map((line, index) => line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""))
    .join("");
  return mergeText(
    inlineNodes(
      source.replace(/[ \t]+$/, ""),
      {
        singleTilde: state.options.singleTilde ?? true,
        breaks: state.options.breaks ?? false,
      },
      state.definitions,
    ),
  );
}

export function blockNodes(block: Block, state: TreeState): MarkdownNode[] {
  const inline = (source: string) =>
    inlineNodes(
      source,
      {
        singleTilde: state.options.singleTilde ?? true,
        breaks: false,
      },
      state.definitions,
    );
  switch (block.kind) {
    case "paragraph": {
      const children = paragraphNodes(block, state);
      return [
        block.heading ? element(`h${block.heading}`, {}, children) : element("p", {}, children),
      ];
    }
    case "heading":
      return [element(`h${block.level}`, {}, inline(block.text.trim()))];
    case "hr":
      return [element("hr")];
    case "code": {
      const value = block.lines
        .map(
          (line, index) => line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""),
        )
        .join("");
      const language = block.info.split(/\s/)[0];
      return [
        element("pre", {}, [
          element("code", language ? { className: [`language-${language}`] } : {}, [
            text(value ? `${value}\n` : ""),
          ]),
        ]),
      ];
    }
    case "html":
      return [
        {
          type: "raw",
          value: block.lines
            .map(
              (line, index) =>
                line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""),
            )
            .join(""),
        },
      ];
    case "directive": {
      const template = resolveCodexArtifactTemplate(block.attributes);
      if (!template) return [element("p", {}, [text(block.source)])];
      return [
        element("div", {
          dataCodexArtifactTemplate: "true",
          dataArtifactKind: template.artifactKind,
          dataDisplayName: template.displayName,
          ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
          dataSkillDirectory: template.skillDirectory,
          dataSkillName: template.skillName,
        }),
      ];
    }
    case "table": {
      const [header = [], ...body] = block.rows;
      const row = (cells: string[], tag: string) =>
        element(
          "tr",
          {},
          wrap(
            Array.from({ length: block.aligns }, (_, index) =>
              element(tag, {}, inline(cells[index] ?? "")),
            ),
            true,
          ),
        );
      const sections = [element("thead", {}, wrap([row(header, "th")], true))];
      if (body.length > 0)
        sections.push(
          element(
            "tbody",
            {},
            wrap(
              body.map((cells) => row(cells, "td")),
              true,
            ),
          ),
        );
      return [element("table", {}, wrap(sections, true))];
    }
    case "quote": {
      const children = block.children.flatMap((child) => blockNodes(child, state));
      const first = children[0];
      const head = first?.tagName === "p" ? first.children?.[0] : undefined;
      const marker = head?.type === "text" ? GITHUB_ALERT_MARKER.exec(head.value ?? "") : null;
      if (first && head && marker) {
        const remainder = head.value!.slice(marker[0].length);
        if (remainder.length > 0) head.value = remainder;
        else if (
          /[\r\n]$/.test(marker[0]) ||
          first.children!.length === 1 ||
          isBreak(first.children![1])
        ) {
          first.children!.shift();
          if (isBreak(first.children![0])) {
            first.children!.shift();
            const next = first.children![0];
            if (next?.type === "text") next.value = next.value!.replace(/^(?:\r\n|\r|\n)/, "");
            if (next?.value === "") first.children!.shift();
          }
          if (first.children!.length === 0) children.shift();
        }
      }
      return [element("blockquote", {}, wrap(children, true))];
    }
    case "list": {
      const items = block.children.map((item) =>
        listItem(item as Extract<Block, { kind: "item" }>, block.tight, state),
      );
      return [
        element(
          block.ordered ? "ol" : "ul",
          block.ordered && block.first !== 1 ? { start: block.first } : {},
          wrap(items, true),
        ),
      ];
    }
    case "item":
      return [listItem(block, true, state)];
    case "footnote":
      return [];
  }
}

function listItem(
  item: Extract<Block, { kind: "item" }>,
  tight: boolean,
  state: TreeState,
): MarkdownNode {
  const first = item.children[0];
  let checked: boolean | undefined;
  if (first?.kind === "paragraph") {
    const task = /^\[([ xX])\](?=[ \t]|$)/.exec(first.lines[0] ?? "");
    if (task && (first.lines[0]!.length > 3 || first.lines.length > 1)) {
      checked = task[1] !== " ";
      first.lines[0] = first.lines[0]!.slice(3).replace(/^[ \t]/, "");
      if (first.lines[0] === "" && first.lines.length > 1) {
        first.lines.shift();
        first.eols.shift();
      }
    }
  }
  const children: MarkdownNode[] = [];
  item.children.forEach((child, index) => {
    const nodes = blockNodes(child, state);
    if (!tight || index !== 0 || child.kind !== "paragraph") children.push(text("\n"));
    for (const node of nodes) {
      if (tight && child.kind === "paragraph" && node.tagName === "p")
        children.push(...node.children!);
      else children.push(node);
    }
  });
  const tail = item.children.at(-1);
  if (tail && (!tight || tail.kind !== "paragraph")) children.push(text("\n"));
  if (checked !== undefined) {
    const paragraph = children.find((node) => node.tagName === "p");
    const target = paragraph?.children ?? children;
    if (target.length > 0) target.splice(0, 0, text(" "));
    target.splice(0, 0, element("input", { type: "checkbox", checked, disabled: true }));
  }
  return element("li", {}, children);
}

/** Appends referenced footnote bodies so their text remains searchable, without backref chrome. */
export function footnoteSection(state: TreeState): MarkdownNode | undefined {
  const items: MarkdownNode[] = [];
  // Footnote bodies may reference further footnotes, which join the list.
  for (let index = 0; index < state.definitions.footnoteOrder.length; index++) {
    const label = state.definitions.footnoteOrder[index]!;
    const content = (state.definitions.footnotes.get(label) ?? []).flatMap((block) =>
      blockNodes(block, state),
    );
    items.push(element("li", {}, wrap(content, true)));
  }
  if (items.length === 0) return undefined;
  return element("section", {}, [element("ol", {}, wrap(items, true)), text("\n")]);
}

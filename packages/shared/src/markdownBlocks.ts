import {
  decodeEntities,
  MAX_NESTING_DEPTH,
  normalizeLabel,
  readDirectiveTail,
  unescapeString,
} from "./markdownEntities.ts";
import { isWindowsAbsolutePath } from "./path.ts";

interface Line {
  readonly text: string;
  readonly offset: number;
  readonly eol: string;
}

/** A position inside a line: `column` is where `text[index]` starts, `partial` is the part of a tab already used. */
interface Cursor {
  readonly line: Line;
  index: number;
  column: number;
  partial: number;
}

const tabWidth = (column: number) => 4 - (column % 4);

function indentOf(cursor: Cursor): number {
  let columns = 0;
  let column = cursor.column;
  for (let index = cursor.index; index < cursor.line.text.length; index++) {
    const character = cursor.line.text[index];
    if (character !== " " && character !== "\t") break;
    const width = character === "\t" ? tabWidth(column) : 1;
    columns += index === cursor.index ? width - cursor.partial : width;
    column += width;
  }
  return columns;
}

function skipColumns(cursor: Cursor, count: number): void {
  let left = count;
  while (left > 0) {
    const character = cursor.line.text[cursor.index];
    if (character !== " " && character !== "\t") return;
    const width = character === "\t" ? tabWidth(cursor.column) : 1;
    const remaining = width - cursor.partial;
    if (remaining > left) {
      cursor.partial += left;
      return;
    }
    left -= remaining;
    cursor.index += 1;
    cursor.column += width;
    cursor.partial = 0;
  }
}

function restOf(cursor: Cursor): string {
  const lineText = cursor.line.text;
  if (cursor.partial === 0) return lineText.slice(cursor.index);
  return " ".repeat(tabWidth(cursor.column) - cursor.partial) + lineText.slice(cursor.index + 1);
}

function advance(cursor: Cursor, count: number): void {
  cursor.index += count;
  cursor.column += count;
  cursor.partial = 0;
}

export type Block =
  | {
      kind: "quote";
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "list";
      ordered: boolean;
      marker: string;
      first: number;
      start: number;
      children: Block[];
      tight: boolean;
      startLine: number;
      endLine: number;
      end: number;
      /** A non-item block followed it, so a same-marker item starts a new list. */
      endedBefore?: boolean;
    }
  | {
      kind: "item";
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      contentIndent: number;
      marker: string;
      number: number;
    }
  | {
      kind: "footnote";
      label: string;
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      contentIndent: number;
    }
  | {
      kind: "paragraph";
      lines: string[];
      eols: string[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      heading?: number;
    }
  | {
      kind: "code";
      lines: string[];
      eols: string[];
      fence?: string;
      fenceIndent: number;
      info: string;
      closed: boolean;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "html";
      lines: string[];
      eols: string[];
      end: number;
      endCondition: RegExp | null;
      start: number;
      startLine: number;
      endLine: number;
      closed: boolean;
    }
  | {
      kind: "heading";
      level: number;
      text: string;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | { kind: "hr"; start: number; end: number; startLine: number; endLine: number }
  | {
      kind: "table";
      rows: string[][];
      aligns: number;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "directive";
      attributes: Record<string, string | null>;
      source: string;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    };

type Container =
  | Extract<Block, { kind: "quote" | "item" | "list" | "footnote" }>
  | { kind: "root"; children: Block[] };

export interface Definitions {
  readonly links: Map<string, { url: string; title?: string }>;
  readonly footnotes: Map<string, Block[]>;
  readonly footnoteOrder: string[];
}

export const createDefinitions = (): Definitions => ({
  links: new Map(),
  footnotes: new Map(),
  footnoteOrder: [],
});

const ARTIFACT_TEMPLATE = /^ {0,3}::artifact-template(?=$|[\s[{])/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const HTML_BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTE = `(?:[ \\t\\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \\t\\n]*=[ \\t\\n]*(?:[^"'=<>\`/\\x00-\\x20]+|'[^']*'|"[^"]*"))?)`;
const OPEN_TAG = `<${TAG_NAME}${ATTRIBUTE}*[ \\t\\n]*/?>`;
const CLOSE_TAG = `</${TAG_NAME}[ \\t\\n]*>`;
const HTML_BLOCK_STARTS: ReadonlyArray<[RegExp, RegExp | null, boolean]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i, true],
  [/^ {0,3}<!--/, /-->/, true],
  [/^ {0,3}<\?/, /\?>/, true],
  [/^ {0,3}<![A-Za-z]/, />/, true],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/, true],
  [new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAGS})(?:\\s|/?>|$)`, "i"), null, true],
  [new RegExp(`^ {0,3}(?:${OPEN_TAG}|${CLOSE_TAG})[ \\t]*$`), null, false],
];

/** Linear CommonMark ATX heading parser; avoids regex backtracking and double-stripping `#`. */
function parseAtxHeading(rest: string): { readonly level: number; readonly text: string } | null {
  let cursor = 0;
  let spaces = 0;
  while (cursor < rest.length && spaces < 3 && rest[cursor] === " ") {
    cursor++;
    spaces++;
  }
  const hashStart = cursor;
  while (cursor < rest.length && rest[cursor] === "#") cursor++;
  const level = cursor - hashStart;
  if (level < 1 || level > 6) return null;
  if (cursor < rest.length && rest[cursor] !== " " && rest[cursor] !== "\t") return null;
  while (cursor < rest.length && (rest[cursor] === " " || rest[cursor] === "\t")) cursor++;
  let end = rest.length;
  while (end > cursor && (rest[end - 1] === " " || rest[end - 1] === "\t")) end--;
  let hashEnd = end;
  while (hashEnd > cursor && rest[hashEnd - 1] === "#") hashEnd--;
  if (hashEnd < end) {
    if (hashEnd === cursor) {
      end = cursor;
    } else if (rest[hashEnd - 1] === " " || rest[hashEnd - 1] === "\t") {
      end = hashEnd;
      while (end > cursor && (rest[end - 1] === " " || rest[end - 1] === "\t")) end--;
    }
  }
  return { level, text: rest.slice(cursor, end) };
}

function htmlBlockStart(source: string, interruptsParagraph: boolean) {
  for (const [start, end, interrupts] of HTML_BLOCK_STARTS) {
    if ((interrupts || !interruptsParagraph) && start.test(source)) return { end };
  }
  return undefined;
}

function splitLines(source: string): Line[] {
  const lines: Line[] = [];
  const pattern = /\r\n|\r|\n/g;
  let offset = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    lines.push({ text: source.slice(offset, match.index), offset, eol: match[0] });
    offset = match.index + match[0].length;
  }
  lines.push({ text: source.slice(offset), offset, eol: "" });
  return lines;
}

function tableCells(row: string): string[] {
  let content = row.trim();
  if (content.startsWith("|")) content = content.slice(1);
  if (content.endsWith("|") && !content.endsWith("\\|")) content = content.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < content.length; index++) {
    if (content[index] === "\\" && content[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (content[index] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += content[index];
  }
  cells.push(cell.trim());
  return cells;
}

/** Linear CommonMark link reference definition parser starting at `start`. */
function readLinkDefinition(
  source: string,
  start: number,
): {
  readonly label: string;
  readonly destination: string;
  readonly title: string | undefined;
  readonly end: number;
  readonly lines: number;
} | null {
  if (source[start] !== "[") return null;
  let cursor = start + 1;
  let labelChars = 0;
  let labelLines = 0;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (ch === "]") break;
    if (ch === "[") return null;
    if (ch === "\\") {
      if (cursor + 1 >= source.length) return null;
      if (source[cursor + 1] === "\n") labelLines += 1;
      cursor += 2;
      labelChars += 1;
    } else {
      if (ch === "\n") labelLines += 1;
      cursor += 1;
      labelChars += 1;
    }
    if (labelChars > 999) return null;
  }
  if (labelChars === 0 || source[cursor] !== "]" || source[cursor + 1] !== ":") return null;
  const rawLabel = source.slice(start + 1, cursor);
  if (rawLabel.trim() === "") return null;
  cursor += 2;

  const skipHorizontal = () => {
    while (cursor < source.length && (source[cursor] === " " || source[cursor] === "\t")) cursor++;
  };
  let lines = labelLines;
  skipHorizontal();
  if (source[cursor] === "\n") {
    cursor += 1;
    lines += 1;
    skipHorizontal();
  }
  if (cursor >= source.length) return null;

  let destination: string;
  if (source[cursor] === "<") {
    const destStart = cursor + 1;
    cursor += 1;
    while (cursor < source.length) {
      const ch = source[cursor]!;
      if (ch === ">") break;
      if (ch === "<" || ch === "\n") return null;
      if (ch === "\\") {
        if (cursor + 1 >= source.length || source[cursor + 1] === "\n") return null;
        cursor += 2;
      } else cursor += 1;
    }
    if (source[cursor] !== ">") return null;
    destination = source.slice(destStart, cursor);
    cursor += 1;
  } else {
    const destStart = cursor;
    while (cursor < source.length && !/\s/.test(source[cursor]!)) cursor++;
    if (cursor === destStart) return null;
    destination = source.slice(destStart, cursor);
  }

  const afterDest = cursor;
  const linesAfterDest = lines;
  skipHorizontal();
  const sawNewlineBeforeTitle = source[cursor] === "\n";
  if (sawNewlineBeforeTitle) {
    cursor += 1;
    lines += 1;
    skipHorizontal();
  }
  const hasSpaceBeforeTitle = cursor > afterDest;
  const titleOpen = source[cursor];
  if (hasSpaceBeforeTitle && (titleOpen === '"' || titleOpen === "'" || titleOpen === "(")) {
    const titleClose = titleOpen === "(" ? ")" : titleOpen;
    const titleStart = cursor + 1;
    let titleCursor = titleStart;
    let titleLines = 0;
    let validTitle = false;
    while (titleCursor < source.length) {
      const ch = source[titleCursor]!;
      if (ch === titleClose) {
        validTitle = true;
        break;
      }
      if (titleOpen === "(" && ch === "(") break;
      if (ch === "\\") {
        if (titleCursor + 1 >= source.length) break;
        if (source[titleCursor + 1] === "\n") titleLines += 1;
        titleCursor += 2;
      } else {
        if (ch === "\n") titleLines += 1;
        titleCursor += 1;
      }
    }
    if (validTitle) {
      let endCursor = titleCursor + 1;
      while (
        endCursor < source.length &&
        (source[endCursor] === " " || source[endCursor] === "\t")
      ) {
        endCursor++;
      }
      if (endCursor === source.length || source[endCursor] === "\n") {
        const consumedNewline = source[endCursor] === "\n";
        return {
          label: rawLabel,
          destination,
          title: source.slice(titleStart, titleCursor),
          end: consumedNewline ? endCursor + 1 : endCursor,
          lines: lines + titleLines + 1,
        };
      }
    }
  }

  // No valid title: verify trailing whitespace to line end after destination.
  cursor = afterDest;
  skipHorizontal();
  if (cursor < source.length && source[cursor] !== "\n") return null;
  const consumedNewline = source[cursor] === "\n";
  return {
    label: rawLabel,
    destination,
    title: undefined,
    end: consumedNewline ? cursor + 1 : cursor,
    lines: linesAfterDest + 1,
  };
}

/** Takes link reference definitions off the paragraph's start; drops it if nothing remains. */
function finishParagraph(
  paragraph: Extract<Block, { kind: "paragraph" }>,
  parent: Container,
  definitions: Definitions,
) {
  if (!paragraph.lines[0]?.startsWith("[")) return;
  let consumedLines = 0;
  const joined = paragraph.lines.join("\n");
  let offset = 0;
  while (offset < joined.length) {
    const definition = readLinkDefinition(joined, offset);
    if (!definition) break;
    const label = normalizeLabel(definition.label);
    const url = isWindowsAbsolutePath(definition.destination)
      ? decodeEntities(definition.destination)
      : unescapeString(definition.destination);
    if (!definitions.links.has(label)) {
      const title = definition.title === undefined ? undefined : unescapeString(definition.title);
      definitions.links.set(label, { url, ...(title === undefined ? {} : { title }) });
    }
    consumedLines += definition.lines;
    offset = definition.end;
  }
  if (consumedLines === 0) return;
  paragraph.lines.splice(0, consumedLines);
  paragraph.eols.splice(0, consumedLines);
  if (paragraph.lines.length === 0) {
    const index = parent.children.lastIndexOf(paragraph);
    if (index >= 0) parent.children.splice(index, 1);
  }
}

/** The last line holding content, past any blank lines a container took. */
function contentEnd(block: Block): number {
  if (block.kind !== "list" && block.kind !== "item" && block.kind !== "quote")
    return block.endLine;
  const last = block.children.at(-1);
  return last === undefined ? block.startLine : Math.max(block.startLine, contentEnd(last));
}

/** A list is loose when a blank line separates its items or two blocks inside one. */
function settleLists(blocks: Block[]) {
  for (const block of blocks) {
    if (block.kind === "list") {
      const items = block.children as Array<Extract<Block, { kind: "item" }>>;
      block.end = items.at(-1)?.end ?? block.end;
      block.endLine = contentEnd(block);
      block.tight = items.every((item, index) => {
        const next = items[index + 1];
        if (next && next.startLine > contentEnd(item) + 1) return false;
        return item.children.every((child, childIndex) => {
          const following = item.children[childIndex + 1];
          return !following || following.startLine <= contentEnd(child) + 1;
        });
      });
      for (const item of items) settleLists(item.children);
    } else if (block.kind === "quote" || block.kind === "footnote") settleLists(block.children);
  }
}

/** Parses the block structure of `source`, CommonMark style, with GFM tables and footnotes. */
export function parseMarkdownBlocks(source: string, definitions: Definitions): Block[] {
  const lines = splitLines(source);
  const root: Container = { kind: "root", children: [] };
  const open: Array<Extract<Container, { kind: "quote" | "item" | "footnote" }>> = [];
  let tip: Extract<Block, { kind: "paragraph" | "code" | "html" | "table" }> | undefined;
  let tipParent: Container = root;
  const lastLine = lines.length - 1;

  const innermost = (): Container => open.at(-1) ?? root;
  const closeTip = () => {
    if (tip?.kind === "code" && !tip.fence) {
      while (tip.lines.length > 0 && tip.lines.at(-1)!.trim() === "") {
        tip.lines.pop();
        tip.eols.pop();
      }
    }
    if (tip?.kind === "paragraph") finishParagraph(tip, tipParent, definitions);
    tip = undefined;
  };
  const closeContainers = (depth: number, lineIndex: number) => {
    if (open.length > depth) closeTip();
    while (open.length > depth) {
      const container = open.pop()!;
      container.endLine = Math.max(container.endLine, lineIndex - 1);
    }
  };
  const add = (block: Block) => {
    const parent = innermost();
    if (block.kind === "item") {
      const list = parent.children.at(-1);
      const marker = block.marker;
      if (list?.kind === "list" && list.marker === marker && !list.endedBefore) {
        list.children.push(block);
      } else {
        const ordered = /\d/.test(marker);
        parent.children.push({
          kind: "list",
          ordered,
          marker,
          first: block.number,
          start: block.start,
          children: [block],
          tight: true,
          startLine: block.startLine,
          endLine: block.endLine,
          end: block.end,
        });
      }
      return;
    }
    const last = parent.children.at(-1);
    if (last?.kind === "list") last.endedBefore = true;
    parent.children.push(block);
  };
  const lineEnd = (index: number) => lines[index]!.offset + lines[index]!.text.length;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (lineIndex === lastLine && line.text === "" && lineIndex > 0) break;
    const cursor: Cursor = { line, index: 0, column: 0, partial: 0 };
    let matched = 0;
    for (const container of open) {
      if (container.kind === "quote") {
        const indent = indentOf(cursor);
        if (indent <= 3 && restOf(cursor).trimStart().startsWith(">")) {
          skipColumns(cursor, indent);
          advance(cursor, 1);
          if (line.text[cursor.index] === " " || line.text[cursor.index] === "\t")
            skipColumns(cursor, 1);
        } else break;
      } else {
        const blank = restOf(cursor).trim() === "";
        if (blank) {
          if (container.children.length === 0 && container.startLine < lineIndex) break;
          skipColumns(cursor, Math.min(indentOf(cursor), container.contentIndent));
        } else if (indentOf(cursor) >= container.contentIndent) {
          skipColumns(cursor, container.contentIndent);
        } else break;
      }
      matched += 1;
    }

    if ((tip?.kind === "code" && tip.fence) || tip?.kind === "html") {
      if (matched === open.length) {
        const rest = restOf(cursor);
        if (tip.kind === "code") {
          const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (close && close[1]![0] === tip.fence![0] && close[1]!.length >= tip.fence!.length) {
            tip.closed = true;
            tip.end = lineEnd(lineIndex);
            tip.endLine = lineIndex;
            tip = undefined;
            continue;
          }
          const strip = Math.min(indentOf(cursor), tip.fenceIndent);
          skipColumns(cursor, strip);
          tip.lines.push(restOf(cursor));
          tip.eols.push(line.eol);
          tip.end = lineEnd(lineIndex);
          tip.endLine = lineIndex;
          continue;
        }
        if (tip.endCondition || rest.trim() !== "") {
          tip.lines.push(rest);
          tip.eols.push(line.eol);
          tip.end = lineEnd(lineIndex);
          tip.endLine = lineIndex;
          if (tip.endCondition?.test(rest)) {
            tip.closed = true;
            tip = undefined;
          }
          continue;
        }
        tip = undefined;
      } else {
        closeContainers(matched, lineIndex);
      }
    }

    // New containers.
    let rest = restOf(cursor);
    let lazy = tip?.kind === "paragraph" && matched < open.length;
    for (;;) {
      if (open.length >= MAX_NESTING_DEPTH) break;
      const indent = indentOf(cursor);
      if (indent >= 4) break;
      const content = rest.slice(indent);
      const footnote = /^\[\^([^\]\s]+)\]:/.exec(content);
      if (footnote) {
        closeContainers(matched, lineIndex);
        if (tip) closeTip();
        skipColumns(cursor, indent);
        advance(cursor, footnote[0].length);
        skipColumns(cursor, indentOf(cursor));
        const definition: Extract<Block, { kind: "footnote" }> = {
          kind: "footnote",
          label: normalizeLabel(footnote[1]!),
          children: [],
          start: line.offset + cursor.index,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
          contentIndent: 4,
        };
        add(definition);
        open.push(definition);
        matched = open.length;
        lazy = false;
        rest = restOf(cursor);
        continue;
      }
      if (content.startsWith(">")) {
        closeContainers(matched, lineIndex);
        if (tip) closeTip();
        skipColumns(cursor, indent);
        advance(cursor, 1);
        if (line.text[cursor.index] === " " || line.text[cursor.index] === "\t")
          skipColumns(cursor, 1);
        const quote: Extract<Block, { kind: "quote" }> = {
          kind: "quote",
          children: [],
          start: line.offset + cursor.index - 1,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        };
        add(quote);
        open.push(quote);
        matched = open.length;
        lazy = false;
        rest = restOf(cursor);
        continue;
      }
      const marker = /^(?:([-+*])|(\d{1,9})([.)]))(?=[ \t]|$)/.exec(content);
      if (!marker || THEMATIC_BREAK.test(rest)) break;
      const afterMarker = content.slice(marker[0].length);
      const blankItem = afterMarker.trim() === "";
      const interrupting = tip?.kind === "paragraph" && matched === open.length;
      if (interrupting && (blankItem || (marker[2] !== undefined && marker[2] !== "1"))) break;
      closeContainers(matched, lineIndex);
      if (tip) closeTip();
      skipColumns(cursor, indent);
      const markerStart = line.offset + cursor.index;
      advance(cursor, marker[0].length);
      const spaces = indentOf(cursor);
      let contentIndent: number;
      if (blankItem) contentIndent = marker[0].length + 1;
      else if (spaces >= 5) {
        contentIndent = marker[0].length + 1;
        skipColumns(cursor, 1);
      } else {
        contentIndent = marker[0].length + spaces;
        skipColumns(cursor, spaces);
      }
      const item = {
        kind: "item",
        children: [],
        start: markerStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
        contentIndent: indent + contentIndent,
        marker: marker[1] ?? marker[3]!,
        number: marker[2] === undefined ? 1 : Number(marker[2]),
      } satisfies Block;
      add(item);
      open.push(item);
      matched = open.length;
      lazy = false;
      rest = restOf(cursor);
    }

    const indent = indentOf(cursor);
    const trimmed = rest.trim();
    if (lazy) {
      const continuation =
        trimmed !== "" &&
        (indent >= 4 ||
          (!THEMATIC_BREAK.test(rest) &&
            parseAtxHeading(rest) === null &&
            !FENCE_OPEN.test(rest) &&
            !htmlBlockStart(rest, true)));
      // micromark starts an HTML block that cannot interrupt a paragraph inside the lazy containers.
      if (continuation && indent < 4 && tip?.kind === "paragraph" && htmlBlockStart(rest, false)) {
        closeTip();
        const block: Extract<Block, { kind: "html" }> = {
          kind: "html",
          lines: [rest],
          eols: [line.eol],
          endCondition: null,
          closed: false,
          start: line.offset + cursor.index + (rest.length - rest.trimStart().length),
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        };
        add(block);
        tip = block;
        tipParent = innermost();
        continue;
      }
      if (continuation && tip?.kind === "paragraph") {
        tip.lines.push(rest.trimStart());
        tip.eols.push(line.eol);
        tip.end = lineEnd(lineIndex);
        tip.endLine = lineIndex;
        for (const container of open) container.endLine = lineIndex;
        continue;
      }
    }
    closeContainers(matched, lineIndex);
    for (const container of open) {
      container.endLine = lineIndex;
      container.end = lineEnd(lineIndex);
    }

    const parent = innermost();
    if (trimmed === "") {
      if (tip?.kind === "code") {
        skipColumns(cursor, Math.min(4, indent));
        tip.lines.push(restOf(cursor));
        tip.eols.push(line.eol);
      } else if (tip) closeTip();
      continue;
    }
    if (tip?.kind === "code" && indent >= 4) {
      skipColumns(cursor, 4);
      tip.lines.push(restOf(cursor));
      tip.eols.push(line.eol);
      tip.end = lineEnd(lineIndex);
      tip.endLine = lineIndex;
      continue;
    }
    if (tip?.kind === "table") {
      if (
        indent < 4 &&
        !THEMATIC_BREAK.test(rest) &&
        parseAtxHeading(rest) === null &&
        !FENCE_OPEN.test(rest) &&
        !htmlBlockStart(rest, false)
      ) {
        tip.rows.push(tableCells(rest));
        tip.end = lineEnd(lineIndex);
        tip.endLine = lineIndex;
        continue;
      }
      closeTip();
    }
    const paragraph = tip?.kind === "paragraph" ? tip : undefined;
    const blockStart =
      line.offset + cursor.index + (indent < 4 ? rest.length - rest.trimStart().length : 0);
    if (paragraph) {
      const setext = SETEXT.exec(rest);
      if (setext && indent < 4) {
        finishParagraph(paragraph, tipParent, definitions);
        tip = undefined;
        if (paragraph.lines.length > 0) {
          paragraph.heading = setext[1]![0] === "=" ? 1 : 2;
          paragraph.end = lineEnd(lineIndex);
          paragraph.endLine = lineIndex;
          continue;
        }
      } else if (
        indent < 4 &&
        TABLE_DELIMITER.test(rest) &&
        rest.includes("-") &&
        tableCells(rest).length === tableCells(paragraph.lines.at(-1)!).length
      ) {
        const header = paragraph.lines.pop()!;
        paragraph.eols.pop();
        const headerLine = paragraph.endLine;
        paragraph.endLine -= 1;
        if (paragraph.lines.length > 0) {
          paragraph.eols[paragraph.eols.length - 1] = "";
          finishParagraph(paragraph, parent, definitions);
        } else parent.children.pop();
        const table: Extract<Block, { kind: "table" }> = {
          kind: "table",
          rows: [tableCells(header)],
          aligns: tableCells(rest).length,
          start: lines[headerLine]!.offset,
          end: lineEnd(lineIndex),
          startLine: headerLine,
          endLine: lineIndex,
        };
        parent.children.push(table);
        tip = table;
        tipParent = parent;
        continue;
      }
    }
    if (indent >= 4 && !paragraph) {
      skipColumns(cursor, 4);
      const code: Extract<Block, { kind: "code" }> = {
        kind: "code",
        lines: [restOf(cursor)],
        eols: [line.eol],
        fenceIndent: 0,
        info: "",
        closed: true,
        start: line.offset + cursor.index,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(code);
      tip = code;
      tipParent = parent;
      continue;
    }
    const fence = indent < 4 ? FENCE_OPEN.exec(rest) : null;
    if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
      if (tip) closeTip();
      const code: Extract<Block, { kind: "code" }> = {
        kind: "code",
        lines: [],
        eols: [],
        fence: fence[2]!,
        fenceIndent: fence[1]!.length,
        info: unescapeString(fence[3]!.trim()),
        closed: false,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(code);
      tip = code;
      tipParent = parent;
      continue;
    }
    const heading = indent < 4 ? parseAtxHeading(rest) : null;
    if (heading) {
      if (tip) closeTip();
      add({
        kind: "heading",
        level: heading.level,
        text: heading.text,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      });
      continue;
    }
    if (indent < 4 && THEMATIC_BREAK.test(rest)) {
      if (tip) closeTip();
      add({
        kind: "hr",
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      });
      continue;
    }
    const html = indent < 4 ? htmlBlockStart(rest, paragraph !== undefined) : undefined;
    if (html) {
      if (tip) closeTip();
      const block: Extract<Block, { kind: "html" }> = {
        kind: "html",
        lines: [rest],
        eols: [line.eol],
        endCondition: html.end,
        closed: false,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(block);
      if (html.end?.test(rest)) block.closed = true;
      else {
        tip = block;
        tipParent = parent;
      }
      continue;
    }
    if (indent < 4 && ARTIFACT_TEMPLATE.test(rest)) {
      const directive = readDirectiveTail(rest.trim(), "::artifact-template".length, true);
      if (directive && rest.trim().slice(directive.end).trim() === "") {
        if (tip) closeTip();
        add({
          kind: "directive",
          attributes: directive.attributes,
          source: rest.trim(),
          start: blockStart,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        });
        continue;
      }
    }
    if (paragraph) {
      paragraph.lines.push(rest.trimStart());
      paragraph.eols.push(line.eol);
      paragraph.end = lineEnd(lineIndex);
      paragraph.endLine = lineIndex;
      continue;
    }
    if (tip) closeTip();
    const block: Extract<Block, { kind: "paragraph" }> = {
      kind: "paragraph",
      lines: [rest.trimStart()],
      eols: [line.eol],
      start: blockStart,
      end: lineEnd(lineIndex),
      startLine: lineIndex,
      endLine: lineIndex,
    };
    add(block);
    tip = block;
    tipParent = parent;
  }
  closeContainers(0, lines.length);
  closeTip();
  settleLists(root.children);
  return root.children;
}

/** Moves footnote definitions out of the document; they render after it when referenced. */
export function collectFootnotes(blocks: Block[], definitions: Definitions): Block[] {
  return blocks.filter((block) => {
    if ("children" in block) block.children = collectFootnotes(block.children, definitions);
    if (block.kind !== "footnote") return true;
    if (!definitions.footnotes.has(block.label))
      definitions.footnotes.set(block.label, block.children);
    return false;
  });
}

export interface MarkdownCodeBlock {
  readonly start: number;
  readonly end: number;
  readonly fence: string | undefined;
  readonly closed: boolean;
}

/** Code blocks at every depth, with the source range from their opening fence or indentation. */
export function markdownCodeBlocks(markdown: string): MarkdownCodeBlock[] {
  const found: MarkdownCodeBlock[] = [];
  const visit = (block: Block) => {
    if (block.kind === "code") {
      found.push({ start: block.start, end: block.end, fence: block.fence, closed: block.closed });
    }
    if ("children" in block) block.children.forEach(visit);
  };
  parseMarkdownBlocks(markdown, createDefinitions()).forEach(visit);
  return found;
}

/** The last root-level block, for callers that append to a reply. */
export function lastMarkdownBlock(markdown: string) {
  const block = parseMarkdownBlocks(markdown, createDefinitions()).at(-1);
  if (!block) return undefined;
  let closing: string | undefined;
  if (block.kind === "code" && !block.closed && block.fence !== undefined) {
    closing = block.fence;
  } else if (block.kind === "html" && !block.closed && block.endCondition !== null) {
    const firstLine = block.lines[0] ?? "";
    const tag = /^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(firstLine)?.[1];
    if (tag !== undefined) closing = `</${tag}>`;
    else if (/^ {0,3}<!--/.test(firstLine)) closing = "-->";
    else if (/^ {0,3}<\?/.test(firstLine)) closing = "?>";
    else if (/^ {0,3}<!\[CDATA\[/.test(firstLine)) closing = "]]>";
    else if (/^ {0,3}<![A-Za-z]/.test(firstLine)) closing = ">";
  }
  return {
    kind: block.kind,
    source: markdown.slice(block.start, block.end),
    closed: block.kind === "code" || block.kind === "html" ? block.closed : true,
    ...(closing === undefined ? {} : { closing }),
  };
}

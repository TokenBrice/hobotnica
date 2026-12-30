const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/u;
// A bare number may still grow into "1." while the line streams in.
const LIST_ITEM = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])(?:\s|$)|\d{1,9}$)/u;
const ITEM_MARKER = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])(?= |$)/u;
const CONTAINER_PREFIX = /^(?:[ \t>]+|(?:[-+*]|\d{1,9}[.)])[ \t]+)*/u;
const RAW_HTML = /<(?!https?:)[a-z/!?]/iy;

/** Where the first unescaped `]` of an open link label sits, or -1 when the line leaves it open. */
function findLabelEnd(line: string, from: number): number {
  for (let index = from; index < line.length; index += 1) {
    if (line[index] === "\\") index += 1;
    else if (line[index] === "]") return index;
  }
  return -1;
}

/**
 * Scans one line for a raw tag outside code spans. Each backtick run looks up its closing run by
 * length, so unmatched runs stay linear. `openSpan` reports a run left to a later line.
 */
function scanInline(line: string): { readonly html: boolean; readonly openSpan: boolean } {
  const runs = new Map<number, number[]>();
  for (const { 0: run, index } of line.matchAll(/`+/gu)) {
    const starts = runs.get(run.length);
    if (starts === undefined) runs.set(run.length, [index]);
    else starts.push(index);
  }
  const passed = new Map<number, number>();
  let openSpan = false;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") {
      let length = 1;
      while (line[index + length] === "`") length += 1;
      index += length;
      const starts = runs.get(length) ?? [];
      let next = passed.get(length) ?? 0;
      while (next < starts.length && starts[next]! < index) next += 1;
      passed.set(length, next);
      if (next < starts.length) index = starts[next]! + length;
      else openSpan = true;
      continue;
    }
    if (char === "<") {
      RAW_HTML.lastIndex = index;
      if (RAW_HTML.test(line)) return { html: true, openSpan };
    }
    index += 1;
  }
  return { html: false, openSpan };
}

/** Expands leading tabs, so indentation compares in columns. */
function expandIndent(line: string): string {
  const lead = /^[ \t]*/u.exec(line)![0];
  if (!lead.includes("\t")) return line;
  let columns = 0;
  for (const char of lead) columns += char === "\t" ? 4 - (columns % 4) : 1;
  return " ".repeat(columns) + line.slice(lead.length);
}

/**
 * Splits Markdown at blank lines where rendering each part alone gives the same HTML as the whole.
 * Appending text only changes the last part, except when it adds a link or footnote definition:
 * definitions apply document-wide, so such text is not split. Raw HTML can span blank lines, so
 * nothing after its first tag is split either.
 */
export function splitMarkdownBlocks(markdown: string): ReadonlyArray<string> {
  const blocks: string[] = [];
  let start = 0;
  let offset = 0;
  let hasContent = false;
  let afterBlank = false;
  let inList = false;
  let splittable = true;
  // Content columns of the open list items, outermost first.
  let items: number[] = [];
  // The paragraph may have swallowed a marker or outlived its item, so `items` is a guess.
  let uncertain = false;
  let inParagraph = false;
  let emptyItem = false;
  let openSpan = false;
  let openLabel = false;
  let fence: { readonly marker: string; readonly minIndent: number } | null = null;

  for (const source of markdown.split("\n")) {
    const lineStart = offset;
    offset += source.length + 1;
    if (source.trim() === "") {
      // An item can start with at most one blank line, so an empty one ends here.
      if (emptyItem) items.pop();
      emptyItem = false;
      afterBlank = true;
      inParagraph = openSpan = openLabel = false;
      continue;
    }
    const line = expandIndent(source);
    const indent = line.length - line.trimStart().length;

    // Text left of an item's content ends the item together with its fence, and is read afresh.
    if (fence !== null && indent >= fence.minIndent) {
      const run = FENCE.exec(line.slice(fence.minIndent))?.[1];
      if (run?.startsWith(fence.marker) && line.trim() === run) fence = null;
      afterBlank = false;
      continue;
    }
    fence = null;
    emptyItem = false;

    const flush = indent === 0;
    const isItem = LIST_ITEM.test(line);
    if (afterBlank && flush && hasContent && splittable && !(inList && isItem)) {
      blocks.push(markdown.slice(start, lineStart));
      start = lineStart;
      inList = false;
    }
    if (afterBlank && flush) uncertain = false;

    const depth = items.length;
    items = items.filter((column) => column <= indent);
    let left = items.length < depth;
    let column = items.at(-1) ?? 0;
    let content = line.slice(column);
    for (;;) {
      const marker = ITEM_MARKER.exec(content);
      if (marker === null) break;
      const rest = content.slice(marker[0].length);
      if (inParagraph && (rest.trim() === "" || (marker[1] ?? "1") !== "1")) uncertain = true;
      const padding = rest.length - rest.trimStart().length;
      // Five or more spaces after a marker are one space and an indented code block.
      const width = marker[0].length + (padding >= 1 && padding <= 4 && rest.trim() ? padding : 1);
      column += width;
      items.push(column);
      content = content.slice(width);
      inList = true;
      emptyItem = content.trim() === "";
      left = false;
      inParagraph = false;
    }
    if (isItem) inList = true;

    const opening = FENCE.exec(content)?.[1];
    if (opening !== undefined) {
      if (uncertain) splittable = false;
      fence = { marker: opening, minIndent: column };
      inParagraph = openSpan = openLabel = false;
    } else {
      if (left && inParagraph) uncertain = true;
      const label = line.slice(CONTAINER_PREFIX.exec(line)![0].length);
      const startsLabel = label.startsWith("[");
      for (const [text, from] of [
        [line, openLabel ? 0 : -1],
        [label, startsLabel ? 1 : -1],
      ] as const) {
        if (from < 0) continue;
        const end = findLabelEnd(text, from);
        if (end >= 0 && text[end + 1] === ":") return [markdown];
        openLabel = end < 0;
      }
      const inline = scanInline(line);
      // A code span opened on an earlier line may close here, so this line's pairs prove nothing.
      if (inline.html || (openSpan && /<[a-z/!?]/iu.test(line))) splittable = false;
      openSpan ||= inline.openSpan;
      inParagraph = true;
    }
    afterBlank = false;
    hasContent = true;
  }
  blocks.push(markdown.slice(start));
  return blocks;
}

function stripQuoteMarkers(rawLine: string): {
  readonly quoteDepth: number;
  readonly rest: string;
} {
  let quoteDepth = 0;
  let rest = expandIndent(rawLine);
  for (;;) {
    const match = /^ {0,3}> ?/u.exec(rest);
    if (match === null) break;
    quoteDepth += 1;
    rest = expandIndent(rest.slice(match[0].length));
  }
  return { quoteDepth, rest };
}

/**
 * Reports whether `markdown` ends inside an unclosed fenced code block (including inside
 * blockquotes or list items), matching CommonMark fence marker character and length rules.
 */
export function hasOpenTrailingFence(markdown: string): boolean {
  let items: number[] = [];
  let emptyItem = false;
  let fence: {
    readonly marker: string;
    readonly minIndent: number;
    readonly quoteDepth: number;
  } | null = null;

  for (const source of markdown.split("\n")) {
    const { quoteDepth, rest } = stripQuoteMarkers(source);
    if (fence !== null) {
      if (quoteDepth < fence.quoteDepth) {
        fence = null;
      } else if (rest.trim() === "") {
        continue;
      } else {
        const indent = rest.length - rest.trimStart().length;
        if (indent >= fence.minIndent) {
          const closingRun = FENCE.exec(rest.slice(fence.minIndent))?.[1];
          if (closingRun?.startsWith(fence.marker) && rest.trim() === closingRun) {
            fence = null;
          }
          continue;
        }
        fence = null;
      }
    }

    if (rest.trim() === "") {
      if (emptyItem) items.pop();
      emptyItem = false;
      continue;
    }

    emptyItem = false;
    const indent = rest.length - rest.trimStart().length;
    items = items.filter((column) => column <= indent);
    let column = items.at(-1) ?? 0;
    let content = rest.slice(column);
    for (;;) {
      const marker = ITEM_MARKER.exec(content);
      if (marker === null) break;
      const afterMarker = content.slice(marker[0].length);
      const padding = afterMarker.length - afterMarker.trimStart().length;
      const width =
        marker[0].length + (padding >= 1 && padding <= 4 && afterMarker.trim() ? padding : 1);
      column += width;
      items.push(column);
      content = content.slice(width);
      emptyItem = content.trim() === "";
    }

    const opening = FENCE.exec(content)?.[1];
    if (opening !== undefined) {
      fence = { marker: opening, minIndent: column, quoteDepth };
    }
  }

  return fence !== null;
}

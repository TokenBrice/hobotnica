const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/u;
// A bare number may still grow into "1." while the line streams in.
const LIST_ITEM = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])(?:\s|$)|\d{1,9}$)/u;
const DEFINITION = /^[\s>]*(?:(?:[-+*]|\d{1,9}[.)])\s+)*\[(?:[^\]\\]|\\.)+\]:/u;
const ESCAPE_OR_CODE_SPAN = /\\.|(`+)(?!`).*?(?<!`)\1(?!`)/gu;
const RAW_HTML = /<(?!https?:)[a-z/!?]/iu;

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
  let fence: { readonly marker: string; readonly inItem: boolean } | null = null;

  for (const line of markdown.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const flush = /^\S/u.test(line);

    if (fence !== null) {
      const run = FENCE.exec(line)?.[2];
      if (run?.startsWith(fence.marker) && line.trim() === run) fence = null;
      // Unindented text ends a list item together with its fence, so fence tracking is lost.
      else if (fence.inItem && flush) splittable = false;
      continue;
    }
    if (line.trim() === "") {
      afterBlank = true;
      continue;
    }
    if (DEFINITION.test(line)) return [markdown];

    const isItem = LIST_ITEM.test(line);
    if (afterBlank && flush && hasContent && splittable && !(inList && isItem)) {
      blocks.push(markdown.slice(start, lineStart));
      start = lineStart;
      inList = false;
    }
    afterBlank = false;
    hasContent = true;
    if (isItem) inList = true;
    if (RAW_HTML.test(line.replace(ESCAPE_OR_CODE_SPAN, ""))) splittable = false;

    const itemContent = isItem ? line.replace(/^(?:\s*(?:[-+*]|\d{1,9}[.)])\s+)+/u, "") : line;
    const opening = FENCE.exec(itemContent);
    if (opening) {
      fence = { marker: opening[2]!, inItem: inList && (isItem || opening[1] !== "") };
    }
  }
  blocks.push(markdown.slice(start));
  return blocks;
}

// Code comes first so that markup quoted in it stays text. Every alternative stops at the next
// candidate start, and closing tokens are searched for separately, so the scan stays linear.
const MARKUP = /```|`[^`\n]*`|<!--|<details\b|<\/details\s*>/gi;

/** Finds the end of `token` at or after `from`, and stops searching once none is left. */
const endFinder = (text: string, token: string) => {
  let exhausted = false;
  return (from: number) => {
    if (exhausted) return undefined;
    const index = text.indexOf(token, from);
    if (index !== -1) return index + token.length;
    exhausted = true;
    return undefined;
  };
};

function withoutComments(html: string): string {
  let text = "";
  let copied = 0;
  for (;;) {
    const start = html.indexOf("<!--", copied);
    const end = start === -1 ? -1 : html.indexOf("-->", start + 4);
    if (end === -1) return text + html.slice(copied);
    text += `${html.slice(copied, start)} `;
    copied = end + 3;
  }
}

/** Raw characters of a summary that are read, which bounds the tag replacements. */
const SUMMARY_CHARS = 2_000;

function summaryOf(details: string): string {
  const open = /<summary\b/i.exec(details);
  const start = open === null ? 0 : details.indexOf(">", open.index) + 1;
  if (start === 0) return "Details";
  const inner = details.slice(start);
  const close = /<\/summary\s*>/i.exec(inner);
  if (close === null) return "Details";
  const html = withoutComments(inner.slice(0, close.index));
  const cut = html.length > SUMMARY_CHARS;
  const summary = (
    cut
      ? html
          .slice(0, SUMMARY_CHARS)
          .replace(/[\uD800-\uDBFF]$/u, "")
          .replace(/<[^<>]*$/, "")
      : html
  )
    // An icon's alt text can be the only thing that says "failed".
    .replace(/<img\b[^<>]*\balt="([^"]*)"[^<>]*>/gi, " $1 ")
    .replace(/<[^<>]*>|&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return summary === "" ? "Details" : cut ? `${summary}...` : summary;
}

/** About what the cursor for the full text adds to the result. */
const MIN_SAVED_CHARS = 100;

/**
 * Leaves out what the comment's author kept out of the first view: HTML comments, and the inside
 * of `<details>`. Each block keeps its summary and says how much is missing.
 */
export function shortenStatusComment(body: string): string {
  const fenceEnd = endFinder(body, "```");
  const commentEnd = endFinder(body, "-->");
  const tagEnd = endFinder(body, ">");
  const markup = new RegExp(MARKUP);
  let short = "";
  let copied = 0;
  let depth = 0;
  let opened = 0;
  for (let match = markup.exec(body); match !== null; match = markup.exec(body)) {
    const start = match.index;
    const token = match[0].toLowerCase();
    if (token === "```") {
      // Without a closing fence, the first two backticks are an empty code span.
      markup.lastIndex = fenceEnd(markup.lastIndex) ?? start + 2;
    } else if (token === "<!--") {
      const end = commentEnd(markup.lastIndex);
      if (end === undefined) continue;
      markup.lastIndex = end;
      if (depth > 0) continue;
      short += body.slice(copied, start);
      copied = end;
    } else if (token === "<details") {
      const end = tagEnd(markup.lastIndex);
      if (end === undefined) continue;
      markup.lastIndex = end;
      if (depth === 0) opened = start;
      depth += 1;
    } else if (token.startsWith("</") && depth > 0) {
      depth -= 1;
      if (depth > 0) continue;
      const end = markup.lastIndex;
      const details = body.slice(opened, end);
      const marker = `[${summaryOf(details)}: ${details.length} characters left out, read with fullTextCursor]`;
      if (marker.length >= details.length) continue;
      short += body.slice(copied, opened) + marker;
      copied = end;
    }
  }
  short = (short + body.slice(copied)).replace(/\n{3,}/g, "\n\n").trim();
  return body.length - short.length < MIN_SAVED_CHARS ? body : short;
}

const LEGACY_BLOCK =
  /<review_comment\b([^<>]*)>|^<(terminal_context|element_context|preview_annotation)>\n([\s\S]*?)\n<\/\2>/gm;
// Use an invisible context link so find still splits the prose on either side of an inline chip.
const HIDDEN_CONTEXT = "[context](t3-context://v1/terminal/legacy)";
const REVIEW_ATTRIBUTES = /([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*)"/g;

function reviewEnd(text: string, bodyStart: number): number | undefined {
  // Quoted diffs can contain literal closing tags inside backtick fences.
  const boundaries = /^(`{3,})([^\n]*)$|<\/review_comment>/gm;
  boundaries.lastIndex = bodyStart;
  let fenceLength = 0;
  for (let match = boundaries.exec(text); match; match = boundaries.exec(text)) {
    if (match[1]) {
      if (fenceLength === 0) fenceLength = match[1].length;
      else if (match[1].length >= fenceLength && !match[2]?.trim()) fenceLength = 0;
    } else if (fenceLength === 0) {
      return boundaries.lastIndex;
    }
  }
}

export function stripLegacyContextMarkers(text: string): string {
  if (
    !/<(?:terminal_context|element_context|preview_annotation|review_comment)\b|\uFFFC/.test(text)
  ) {
    return text;
  }
  const blocks: { start: number; end: number; tag: string; body: string }[] = [];
  const openings = new RegExp(LEGACY_BLOCK);
  for (let match = openings.exec(text); match; match = openings.exec(text)) {
    if (match[2]) {
      blocks.push({ start: match.index, end: openings.lastIndex, tag: match[2], body: match[3]! });
      continue;
    }
    const attrs = Object.fromEntries(
      Array.from(match[1]!.matchAll(REVIEW_ATTRIBUTES), ([, k, v]) => [k, v]),
    );
    if (
      !attrs.filePath ||
      !attrs.sectionId ||
      !/^\d+$/.test(attrs.startIndex ?? "") ||
      !/^\d+$/.test(attrs.endIndex ?? "")
    ) {
      continue;
    }
    const end = reviewEnd(text, openings.lastIndex);
    if (end === undefined) break;
    blocks.push({ start: match.index, end, tag: "review_comment", body: "" });
    openings.lastIndex = end;
  }

  let suffix = text.length;
  let proseEnd = suffix;
  const terminals: string[] = [];
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    if (text.slice(block.end, suffix).trim()) break;
    suffix = block.start;
    if (block.tag === "review_comment") continue;
    proseEnd = suffix;
    if (block.tag === "terminal_context") {
      const labels = Array.from(
        block.body.matchAll(/^- (.+?) (?:line (\d+)|lines (\d+-\d+)):\s*$/gm),
        ([, label, line, range]) =>
          `@${label!.trim().toLowerCase().replace(/\s+/g, "-")}:${line ?? range}`,
      );
      terminals.unshift(...labels);
    }
  }

  let prose = "";
  let cursor = 0;
  for (const block of blocks) {
    if (block.start >= proseEnd) break;
    if (block.tag !== "review_comment") continue;
    prose += text.slice(cursor, block.start) + HIDDEN_CONTEXT;
    cursor = block.end;
  }
  let placeholder = 0;
  prose = (prose + text.slice(cursor, proseEnd)).replace(/\uFFFC/g, () =>
    placeholder++ < terminals.length ? HIDDEN_CONTEXT : "",
  );
  for (const label of terminals.slice(placeholder)) {
    let at = prose.indexOf(label);
    while (
      at !== -1 &&
      (/(?:\p{L}|\p{N}|\p{M}|[_@.-])$/u.test(prose.slice(0, at)) ||
        /^(?:[\p{L}\p{N}\p{M}_-]|[.@]+[\p{L}\p{N}\p{M}_-])/u.test(prose.slice(at + label.length)))
    ) {
      at = prose.indexOf(label, at + 1);
    }
    if (at !== -1) {
      prose = prose.slice(0, at) + HIDDEN_CONTEXT + prose.slice(at + label.length);
    }
  }
  return proseEnd < text.length ? prose.trimEnd() : prose;
}

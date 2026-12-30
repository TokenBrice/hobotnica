import { Check, Copy, WrapText } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "./useTimedFeedback.ts";
import { useT } from "../i18n/index.ts";
import type { HighlightsEngine } from "../markdown/highlightBridge.ts";
import {
  sanitizeHtmlFailClosed,
  splitHighlightedCodeLines,
  useHighlightsEngine,
} from "../markdown/highlightedCode.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { relativizePath } from "./commandRowShared.tsx";
import { QuoteInReplyButton, useQuoteInReply } from "./QuoteIntoDraft.tsx";
import { buildDiffExcerpt, formatDiffReference } from "./quoteExcerpt.ts";

import "../styles/diff.css";

export type DiffLineKind = "add" | "del" | "context" | "hunk" | "meta";

export interface ParsedDiffLine {
  readonly key: string;
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly prefix: string;
  readonly text: string;
}

export interface UnifiedDiffViewProps {
  readonly diffStr?: string | null | undefined;
  readonly oldStr?: string | null | undefined;
  readonly newStr?: string | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly onOpenFile?: ((path: string) => void) | undefined;
}

const DIFF_FOLD_THRESHOLD = 120;
const DIFF_HIGHLIGHT_MAX_LINES = 400;
const DIFF_HIGHLIGHT_MAX_CHARS = 64_000;
const INTRA_LINE_MAX_CHARS = 400;

interface CharRange {
  readonly start: number;
  readonly end: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Computes a single changed span between paired del/add lines by common prefix/suffix trimming. */
export function computeIntraLineDiffPair(
  oldText: string,
  newText: string,
): { readonly oldRange: CharRange | null; readonly newRange: CharRange | null } {
  if (
    oldText === newText ||
    oldText.length === 0 ||
    newText.length === 0 ||
    oldText.length > INTRA_LINE_MAX_CHARS ||
    newText.length > INTRA_LINE_MAX_CHARS
  ) {
    return { oldRange: null, newRange: null };
  }
  const minLen = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (
    prefix > 0 &&
    ((prefix < oldText.length &&
      isHighSurrogate(oldText.charCodeAt(prefix - 1)) &&
      isLowSurrogate(oldText.charCodeAt(prefix))) ||
      (prefix < newText.length &&
        isHighSurrogate(newText.charCodeAt(prefix - 1)) &&
        isLowSurrogate(newText.charCodeAt(prefix))))
  ) {
    prefix -= 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (
    suffix > 0 &&
    ((oldText.length - suffix > 0 &&
      isHighSurrogate(oldText.charCodeAt(oldText.length - suffix - 1)) &&
      isLowSurrogate(oldText.charCodeAt(oldText.length - suffix))) ||
      (newText.length - suffix > 0 &&
        isHighSurrogate(newText.charCodeAt(newText.length - suffix - 1)) &&
        isLowSurrogate(newText.charCodeAt(newText.length - suffix))))
  ) {
    suffix -= 1;
  }
  // Skip highlighting if almost the entire line changed (noise) or nothing changed.
  const shared = prefix + suffix;
  if (shared < 2 || shared * 3 < minLen) {
    return { oldRange: null, newRange: null };
  }
  const oldEnd = oldText.length - suffix;
  const newEnd = newText.length - suffix;
  return {
    oldRange: oldEnd > prefix ? { start: prefix, end: oldEnd } : null,
    newRange: newEnd > prefix ? { start: prefix, end: newEnd } : null,
  };
}

function decodeEntityLength(html: string, pos: number): number {
  const semi = html.indexOf(";", pos + 1);
  if (semi !== -1 && semi - pos <= 10) {
    return semi - pos + 1;
  }
  return 1;
}

/** Wraps plain-text character range [start, end) inside sanitized HTML without splitting tags or entities. */
export function injectIntraLineMarkIntoHtml(
  html: string,
  range: CharRange,
  className: string,
): string {
  const { start, end } = range;
  if (end <= start) return html;
  let out = "";
  let textOffset = 0;
  let inMark = false;
  let i = 0;
  const openTag = `<mark class="${className}">`;
  const closeTag = "</mark>";

  while (i < html.length) {
    const ch = html[i]!;
    if (ch === "<") {
      const gt = html.indexOf(">", i + 1);
      if (gt === -1) break;
      const tag = html.slice(i, gt + 1);
      if (inMark) {
        out += closeTag + tag + openTag;
      } else {
        out += tag;
      }
      i = gt + 1;
      continue;
    }
    const tokenLen = ch === "&" ? decodeEntityLength(html, i) : 1;
    const token = html.slice(i, i + tokenLen);
    if (!inMark && textOffset >= start && textOffset < end) {
      out += openTag;
      inMark = true;
    }
    out += token;
    textOffset += 1;
    if (inMark && textOffset >= end) {
      out += closeTag;
      inMark = false;
    }
    i += tokenLen;
  }
  if (inMark) {
    out += closeTag;
  }
  return out;
}

function splitDiffPath(filePath: string): { readonly dir: string; readonly base: string } {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (slash < 0) return { dir: "", base: filePath };
  return { dir: filePath.slice(0, slash + 1), base: filePath.slice(slash + 1) };
}

function renderPlainIntraLine(text: string, range: CharRange | null, className: string) {
  if (text.length === 0) return " ";
  if (range === null) return text;
  return (
    <>
      {text.slice(0, range.start)}
      <mark className={className}>{text.slice(range.start, range.end)}</mark>
      {text.slice(range.end)}
    </>
  );
}
const PLAIN_DIFF_EXTENSIONS = new Set(["txt", "text", "plain", "log", "lock"]);
const DIFF_EXT_ALIASES: ReadonlyMap<string, string> = new Map([
  ["pyi", "py"],
  ["conf", "ini"],
  ["cfg", "ini"],
]);
const DIFF_BASENAME_LANGS: ReadonlyMap<string, string> = new Map([
  ["dockerfile", "dockerfile"],
  ["makefile", "makefile"],
  ["gnumakefile", "makefile"],
  [".bashrc", "bash"],
  [".zshrc", "zsh"],
  [".profile", "sh"],
  [".bash_profile", "bash"],
  [".env", "dotenv"],
]);

function inferDiffLanguage(fileName: string | null | undefined): string | null {
  if (!fileName) return null;
  const trimmed = fileName.trim();
  if (trimmed.length === 0) return null;
  const withoutFragment =
    trimmed.split("#")[0]?.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/u, "") ?? "";
  const base = (withoutFragment.split(/[\\/]/u).at(-1) ?? "").toLowerCase();
  if (base.length === 0) return null;

  const exact = DIFF_BASENAME_LANGS.get(base);
  if (exact !== undefined) return exact;
  if (base.startsWith("dockerfile.")) return "dockerfile";
  if (base.startsWith(".env.")) return "dotenv";

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return null;
  const ext = base.slice(dotIdx + 1);
  if (PLAIN_DIFF_EXTENSIONS.has(ext)) return null;
  return DIFF_EXT_ALIASES.get(ext) ?? ext;
}

function highlightDiffStream(
  lines: ReadonlyArray<ParsedDiffLine>,
  indices: ReadonlyArray<number>,
  lang: string,
  engine: HighlightsEngine,
): ReadonlyArray<string> | null {
  if (indices.length === 0) return null;
  const source = indices.map((idx) => lines[idx]?.text ?? "").join("\n");
  try {
    const safeHtml = sanitizeHtmlFailClosed(engine.highlightCodeToHtml(source, lang));
    const slices = splitHighlightedCodeLines(safeHtml, source);
    if (slices === null || slices.length !== indices.length) return null;
    return slices;
  } catch {
    return null;
  }
}

function highlightDiffLines(
  lines: ReadonlyArray<ParsedDiffLine>,
  lang: string,
  engine: HighlightsEngine,
): ReadonlyMap<number, string> | null {
  const newIndices: number[] = [];
  const oldIndices: number[] = [];
  let hasAdd = false;
  let hasDel = false;

  for (let i = 0; i < lines.length; i += 1) {
    const kind = lines[i]!.kind;
    if (kind === "context") {
      newIndices.push(i);
      oldIndices.push(i);
    } else if (kind === "add") {
      hasAdd = true;
      newIndices.push(i);
    } else if (kind === "del") {
      hasDel = true;
      oldIndices.push(i);
    }
  }

  const result = new Map<number, string>();

  if (hasAdd || !hasDel) {
    const highlighted = highlightDiffStream(lines, newIndices, lang, engine);
    if (highlighted !== null) {
      for (let j = 0; j < newIndices.length; j += 1) {
        const lineIdx = newIndices[j]!;
        const html = highlighted[j];
        if (html !== undefined) {
          result.set(lineIdx, html);
        }
      }
    }
  }

  if (hasDel) {
    const highlighted = highlightDiffStream(lines, oldIndices, lang, engine);
    if (highlighted !== null) {
      for (let j = 0; j < oldIndices.length; j += 1) {
        const lineIdx = oldIndices[j]!;
        const line = lines[lineIdx]!;
        if (line.kind === "del" || !result.has(lineIdx)) {
          const html = highlighted[j];
          if (html !== undefined) {
            result.set(lineIdx, html);
          }
        }
      }
    }
  }

  return result.size > 0 ? result : null;
}
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const DIFF_META_PREFIXES = [
  "--- ",
  "+++ ",
  "\\ No newline",
  "diff --git ",
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "rename from ",
  "rename to ",
  "similarity index ",
  "Binary files ",
];

function splitNormalizedLines(raw: string): ReadonlyArray<string> {
  if (raw.length === 0) return [];
  return raw.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n");
}

function synthesizeFallbackLines(
  oldStr: string | null | undefined,
  newStr: string | null | undefined,
): ReadonlyArray<ParsedDiffLine> {
  const oldLines = oldStr ? splitNormalizedLines(oldStr) : [];
  const newLines = newStr ? splitNormalizedLines(newStr) : [];
  if (oldLines.length === 0 && newLines.length === 0) return [];

  let prefixLen = 0;
  while (
    prefixLen < oldLines.length &&
    prefixLen < newLines.length &&
    oldLines[prefixLen] === newLines[prefixLen]
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const parsed: ParsedDiffLine[] = [];
  let oldNum = 1;
  let newNum = 1;
  let seq = 0;

  for (let i = 0; i < prefixLen; i += 1) {
    const o = oldNum++;
    const n = newNum++;
    parsed.push({
      key: `ctx-${o}-${n}-${seq++}`,
      kind: "context",
      oldLine: o,
      newLine: n,
      prefix: " ",
      text: oldLines[i] ?? "",
    });
  }

  const oldMidEnd = oldLines.length - suffixLen;
  for (let i = prefixLen; i < oldMidEnd; i += 1) {
    const o = oldNum++;
    parsed.push({
      key: `del-${o}-${seq++}`,
      kind: "del",
      oldLine: o,
      newLine: null,
      prefix: "-",
      text: oldLines[i] ?? "",
    });
  }

  const newMidEnd = newLines.length - suffixLen;
  for (let i = prefixLen; i < newMidEnd; i += 1) {
    const n = newNum++;
    parsed.push({
      key: `add-${n}-${seq++}`,
      kind: "add",
      oldLine: null,
      newLine: n,
      prefix: "+",
      text: newLines[i] ?? "",
    });
  }

  for (let i = oldMidEnd; i < oldLines.length; i += 1) {
    const o = oldNum++;
    const n = newNum++;
    parsed.push({
      key: `ctx-${o}-${n}-${seq++}`,
      kind: "context",
      oldLine: o,
      newLine: n,
      prefix: " ",
      text: oldLines[i] ?? "",
    });
  }

  return parsed;
}

export function parseUnifiedDiffLines(options: {
  readonly diffStr?: string | null | undefined;
  readonly oldStr?: string | null | undefined;
  readonly newStr?: string | null | undefined;
}): ReadonlyArray<ParsedDiffLine> {
  const { diffStr, oldStr, newStr } = options;
  if (!diffStr || diffStr.length === 0) {
    return synthesizeFallbackLines(oldStr, newStr);
  }

  const rawLines = splitNormalizedLines(diffStr);
  const parsed: ParsedDiffLine[] = [];
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let oldRemaining: number | null = null;
  let newRemaining: number | null = null;
  let inHunk = false;
  let seq = 0;

  const consumeHunkLine = (kind: "add" | "del" | "context") => {
    if (!inHunk) return;
    if ((kind === "del" || kind === "context") && oldRemaining !== null) {
      oldRemaining = Math.max(0, oldRemaining - 1);
    }
    if ((kind === "add" || kind === "context") && newRemaining !== null) {
      newRemaining = Math.max(0, newRemaining - 1);
    }
    if (oldRemaining === 0 && newRemaining === 0) {
      inHunk = false;
      oldRemaining = null;
      newRemaining = null;
    }
  };

  for (const line of rawLines) {
    const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newLine = Number(hunkMatch[3]);
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      inHunk = oldRemaining > 0 || newRemaining > 0;
      parsed.push({
        key: `hunk-${oldLine}-${newLine}-${seq++}`,
        kind: "hunk",
        oldLine: null,
        newLine: null,
        prefix: "",
        text: line,
      });
      continue;
    }

    if (line.startsWith("diff --git ")) {
      inHunk = false;
      oldLine = null;
      newLine = null;
      oldRemaining = null;
      newRemaining = null;
      parsed.push({
        key: `meta-${seq++}`,
        kind: "meta",
        oldLine: null,
        newLine: null,
        prefix: "",
        text: line,
      });
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      parsed.push({
        key: `meta-${seq++}`,
        kind: "meta",
        oldLine: null,
        newLine: null,
        prefix: "",
        text: line,
      });
      continue;
    }

    if (!inHunk && DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      parsed.push({
        key: `meta-${seq++}`,
        kind: "meta",
        oldLine: null,
        newLine: null,
        prefix: "",
        text: line,
      });
      continue;
    }

    if (line.startsWith("+") && (inHunk || !line.startsWith("+++ "))) {
      parsed.push({
        key: `add-${newLine ?? "x"}-${seq++}`,
        kind: "add",
        oldLine: null,
        newLine,
        prefix: "+",
        text: line.slice(1),
      });
      if (newLine !== null) newLine += 1;
      consumeHunkLine("add");
      continue;
    }

    if (line.startsWith("-") && (inHunk || !line.startsWith("--- "))) {
      parsed.push({
        key: `del-${oldLine ?? "x"}-${seq++}`,
        kind: "del",
        oldLine,
        newLine: null,
        prefix: "-",
        text: line.slice(1),
      });
      if (oldLine !== null) oldLine += 1;
      consumeHunkLine("del");
      continue;
    }

    if (inHunk || line.startsWith(" ")) {
      parsed.push({
        key: `ctx-${oldLine ?? "x"}-${newLine ?? "x"}-${seq++}`,
        kind: "context",
        oldLine,
        newLine,
        prefix: " ",
        text: line.startsWith(" ") ? line.slice(1) : line,
      });
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
      consumeHunkLine("context");
      continue;
    }

    parsed.push({
      key: `meta-${seq++}`,
      kind: "meta",
      oldLine: null,
      newLine: null,
      prefix: "",
      text: line,
    });
  }

  return parsed;
}

function lineKindClass(kind: DiffLineKind): string {
  switch (kind) {
    case "add":
      return "cockpit-diff-add";
    case "del":
      return "cockpit-diff-del";
    case "hunk":
      return "cockpit-diff-hunk";
    case "meta":
      return "cockpit-diff-meta";
    case "context":
      return "text-[var(--ink-secondary)]";
  }
}

interface LineSpan {
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
}

interface HunkSpan extends LineSpan {
  readonly path: string | null;
}

function diffHeaderPath(header: string, projectRoot: string | null): string | null {
  let path = header.slice(4).split("\t", 1)[0]!.trim();
  if (path.startsWith('"')) {
    // Codex uses JSON strings. Git also writes octal UTF-8 bytes and C control escapes.
    try {
      const json = path.replace(/\\\\|\\[av]|(?:\\[0-7]{3})+/gu, (escape) => {
        if (escape === "\\\\") return escape;
        if (escape === "\\a") return "\\u0007";
        if (escape === "\\v") return "\\u000b";
        const bytes = escape
          .slice(1)
          .split("\\")
          .map((octal) => Number.parseInt(octal, 8));
        return JSON.stringify(new TextDecoder().decode(Uint8Array.from(bytes))).slice(1, -1);
      });
      path = JSON.parse(json) as string;
    } catch {
      return null;
    }
  }
  if (!path || path === "/dev/null") return null;
  return relativizePath(path.replace(/^[ab]\//u, ""), projectRoot);
}

/** Each hunk's code lines, keyed by its header index. A headerless patch has one span at -1. */
function findHunkSpans(
  lines: ReadonlyArray<ParsedDiffLine>,
  projectRoot: string | null,
): ReadonlyMap<number, HunkSpan> {
  const spans = new Map<number, HunkSpan>();
  let header: number | null = null;
  let path: string | null = null;
  let hasCode = false;
  let hasRawContent = false;
  const close = (end: number) => {
    if (header !== null && end > header + 1) spans.set(header, { start: header + 1, end, path });
    header = null;
  };
  for (const [index, { kind, text }] of lines.entries()) {
    if (kind === "hunk") {
      close(index);
      header = index;
    } else if (kind === "meta") {
      if (text.startsWith("diff --git ")) {
        close(index);
        path = null;
      } else if (text.startsWith("--- ")) {
        close(index);
        path = diffHeaderPath(text, projectRoot);
      } else if (text.startsWith("+++ ")) {
        close(index);
        path = diffHeaderPath(text, projectRoot) ?? path;
      } else if (!DIFF_META_PREFIXES.some((prefix) => text.startsWith(prefix))) {
        hasRawContent = true;
      }
    } else {
      hasCode = true;
    }
  }
  close(lines.length);
  // Older Codex additions contain raw text. Filtering their "meta" lines loses source code.
  if (spans.size === 0 && hasCode && !hasRawContent) {
    spans.set(-1, { start: 0, end: lines.length, path });
  }
  return spans;
}

function readSelectedLines(container: HTMLElement | null): LineSpan | null {
  const selection = globalThis.getSelection?.();
  if (container === null || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const rowOf = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement;
    const row = element?.closest<HTMLElement>("[data-diff-index]");
    return row && container.contains(row) ? row : null;
  };
  const startRow = rowOf(range.startContainer);
  const endRow = rowOf(range.endContainer);
  if (startRow === null || endRow === null) return null;
  const start = Number(startRow.dataset.diffIndex);
  const last = Number(endRow.dataset.diffIndex);
  if (last === start) return { start, end: start + 1 };
  // Selecting to the end of a line can leave the range at the very start of the next one.
  const lead = document.createRange();
  lead.selectNodeContents(endRow.querySelector(".cockpit-diff-code") ?? endRow);
  lead.setEnd(range.endContainer, range.endOffset);
  return { start, end: lead.toString() === "" ? last : last + 1 };
}

export const UnifiedDiffView = memo(function UnifiedDiffView({
  diffStr,
  oldStr,
  newStr,
  fileName,
  onOpenFile,
}: UnifiedDiffViewProps) {
  const t = useT("timeline");
  const [wrappedOverride, setWrappedOverride] = useState<boolean | null>(null);
  const wrapped = wrappedOverride === true;
  const wrapAuto = wrappedOverride === null;
  const { copied, copy } = useCopyFeedback(1_600);
  const [showFull, setShowFull] = useState(false);
  const diffRef = useRef<HTMLDivElement | null>(null);
  const { quote, receipt, threadId } = useQuoteInReply();
  const projectRoot = useCockpitStore((state) => {
    if (threadId === null) return null;
    const thread =
      rootSession(state, threadId).projection?.thread ?? state.shell.threadsById[threadId];
    return (
      thread?.worktreePath ??
      (thread && state.shell.projectsById[thread.projectId]?.workspaceRoot) ??
      null
    );
  });
  const canQuote = quote !== null;

  const parsedLines = useMemo(
    () => parseUnifiedDiffLines({ diffStr, oldStr, newStr }),
    [diffStr, newStr, oldStr],
  );

  const hunkSpans = useMemo(
    () => (canQuote ? findHunkSpans(parsedLines, projectRoot) : null),
    [canQuote, parsedLines, projectRoot],
  );

  const stats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const line of parsedLines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
    return { additions, deletions };
  }, [parsedLines]);

  const copyPayload = useMemo(() => {
    if (diffStr && diffStr.length > 0) return diffStr.replace(/\n$/u, "");
    return parsedLines
      .map((line) => (line.prefix.length > 0 ? `${line.prefix}${line.text}` : line.text))
      .join("\n");
  }, [diffStr, parsedLines]);

  const inferredLang = useMemo(() => inferDiffLanguage(fileName), [fileName]);
  const isFoldable = parsedLines.length > DIFF_FOLD_THRESHOLD;
  const visibleLines = useMemo(
    () => (isFoldable && !showFull ? parsedLines.slice(0, DIFF_FOLD_THRESHOLD) : parsedLines),
    [isFoldable, parsedLines, showFull],
  );

  const intraLineRanges = useMemo(() => {
    const map = new Map<number, CharRange>();
    let index = 0;
    while (index < visibleLines.length) {
      if (visibleLines[index]!.kind !== "del") {
        index += 1;
        continue;
      }
      const delStart = index;
      while (index < visibleLines.length && visibleLines[index]!.kind === "del") {
        index += 1;
      }
      const delCount = index - delStart;
      const addStart = index;
      while (index < visibleLines.length && visibleLines[index]!.kind === "add") {
        index += 1;
      }
      const addCount = index - addStart;
      const pairCount = Math.min(delCount, addCount);
      for (let offset = 0; offset < pairCount; offset += 1) {
        const delIdx = delStart + offset;
        const addIdx = addStart + offset;
        const { oldRange, newRange } = computeIntraLineDiffPair(
          visibleLines[delIdx]!.text,
          visibleLines[addIdx]!.text,
        );
        if (oldRange !== null) map.set(delIdx, oldRange);
        if (newRange !== null) map.set(addIdx, newRange);
      }
    }
    return map;
  }, [visibleLines]);

  const shouldHighlight = useMemo(() => {
    if (
      inferredLang === null ||
      parsedLines.length === 0 ||
      parsedLines.length > DIFF_HIGHLIGHT_MAX_LINES
    ) {
      return false;
    }
    let codeLineCount = 0;
    let totalChars = 0;
    for (const line of visibleLines) {
      if (line.kind === "hunk" || line.kind === "meta") continue;
      codeLineCount += 1;
      totalChars += line.text.length;
      if (totalChars > DIFF_HIGHLIGHT_MAX_CHARS) return false;
    }
    return codeLineCount > 0;
  }, [inferredLang, parsedLines.length, visibleLines]);

  const activeEngine = useHighlightsEngine(shouldHighlight);
  const highlightedLineMap = useMemo(() => {
    if (inferredLang === null || activeEngine === null) return null;
    if (!activeEngine.isSupportedLanguage(inferredLang)) return null;
    return highlightDiffLines(visibleLines, inferredLang, activeEngine);
  }, [activeEngine, inferredLang, visibleLines]);

  if (parsedLines.length === 0) {
    return null;
  }

  const pathParts = fileName ? splitDiffPath(fileName) : null;

  const renderQuoteButton = (header: number, className: string) => {
    const span = hunkSpans?.get(header);
    if (quote === null || span === undefined) return null;
    const path = span.path ?? fileName;
    const lines = parsedLines.slice(span.start, span.end);
    // Without a unified diff the line numbers count from the edited snippet, not from the file.
    const reference = formatDiffReference(path, diffStr ? lines : []);
    return (
      <QuoteInReplyButton
        label={
          reference === null ? t("Quote in reply") : t("Quote {reference} in reply", { reference })
        }
        readExcerpt={() => {
          const selected = readSelectedLines(diffRef.current);
          const intersects = selected && selected.start < span.end && selected.end > span.start;
          return buildDiffExcerpt(path, lines, {
            includeLineNumbers: Boolean(diffStr),
            start: intersects ? Math.max(0, selected.start - span.start) : 0,
            end: intersects ? selected.end - span.start : lines.length,
          });
        }}
        onQuote={quote}
        className={className}
      />
    );
  };

  return (
    <div className="group/diff rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] shadow-[var(--edge-light)]">
      <div className="cockpit-diff-header flex h-7 items-center justify-between gap-2 rounded-t-[calc(var(--radius-card)-1px)] px-3 text-[11px] text-[var(--ink-muted)]">
        <div className="flex min-w-0 items-center gap-2">
          {pathParts ? (
            onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile(fileName!)}
                title={fileName!}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-baseline font-mono text-[var(--ink-secondary)] underline decoration-[var(--hairline-strong)] hover:text-[var(--ink-primary)] hover:decoration-[var(--ink-primary)]"
              >
                {pathParts.dir ? (
                  <span className="min-w-0 truncate text-[var(--ink-muted)]">{pathParts.dir}</span>
                ) : null}
                <span className="shrink-0 font-medium text-[var(--ink-primary)]">
                  {pathParts.base}
                </span>
              </button>
            ) : (
              <span
                title={fileName!}
                className="inline-flex min-w-0 max-w-full items-baseline font-mono text-[var(--ink-secondary)]"
              >
                {pathParts.dir ? (
                  <span className="min-w-0 truncate text-[var(--ink-muted)]">{pathParts.dir}</span>
                ) : null}
                <span className="shrink-0 font-medium text-[var(--ink-primary)]">
                  {pathParts.base}
                </span>
              </span>
            )
          ) : (
            <span className="font-mono">{t("diff")}</span>
          )}
          {stats.additions > 0 || stats.deletions > 0 ? (
            <span className="shrink-0 font-mono tabular-nums">
              {stats.additions > 0 ? (
                <span className="text-[var(--status-success)]">+{stats.additions}</span>
              ) : null}
              {stats.additions > 0 && stats.deletions > 0 ? " " : null}
              {stats.deletions > 0 ? (
                <span className="text-[var(--status-failed)]">−{stats.deletions}</span>
              ) : null}
            </span>
          ) : null}
        </div>
        <div
          className={`flex shrink-0 items-center gap-1 transition-opacity ${
            copied || wrapped
              ? "opacity-100"
              : "opacity-0 group-hover/diff:opacity-100 group-focus-within/diff:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          <button
            type="button"
            onClick={() => setWrappedOverride((prev) => !(prev ?? false))}
            aria-label={t("Toggle diff wrap")}
            aria-pressed={wrapped}
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              wrapped
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>
          {renderQuoteButton(-1, "h-6 w-6 justify-center")}
          <button
            type="button"
            onClick={() => copy(copyPayload)}
            aria-label={t("Copy diff")}
            className={`inline-flex h-6 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              copied ? "px-1.5 text-[var(--status-success)]" : "w-6"
            }`}
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--status-success)]" />
                <span>{t("Copied")}</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      <div
        ref={diffRef}
        data-wrapped={wrapped ? "true" : undefined}
        data-wrap-auto={wrapAuto ? "true" : undefined}
        className={`cockpit-diff overflow-auto rounded-b-[calc(var(--radius-card)-1px)] ${showFull ? "" : "max-h-96"}`}
      >
        {visibleLines.map((line, index) => {
          const intraRange = intraLineRanges.get(index) ?? null;
          const wordMarkClass =
            line.kind === "add" ? "cockpit-diff-word-add" : "cockpit-diff-word-del";
          const rawHighlightedHtml =
            line.text.length > 0 ? highlightedLineMap?.get(index) : undefined;
          const highlightedHtml =
            rawHighlightedHtml !== undefined && intraRange !== null
              ? injectIntraLineMarkIntoHtml(rawHighlightedHtml, intraRange, wordMarkClass)
              : rawHighlightedHtml;
          const singleLineNum = line.kind === "del" ? line.oldLine : (line.newLine ?? line.oldLine);
          return (
            <div
              key={line.key}
              data-diff-index={index}
              className={`cockpit-diff-line ${lineKindClass(line.kind)}`}
            >
              {diffStr ? (
                <>
                  <span className="cockpit-diff-gutter-old w-9 shrink-0 select-none px-1.5 text-right tabular-nums text-[var(--ink-muted)]">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="cockpit-diff-gutter-new w-9 shrink-0 select-none border-r border-[var(--hairline-subtle)] px-1.5 text-right tabular-nums text-[var(--ink-muted)]">
                    {line.newLine ?? ""}
                  </span>
                  <span className="cockpit-diff-gutter-single w-9 shrink-0 select-none border-r border-[var(--hairline-subtle)] px-1.5 text-right tabular-nums text-[var(--ink-muted)]">
                    {singleLineNum ?? ""}
                  </span>
                </>
              ) : null}
              {line.kind === "hunk" || line.kind === "meta" ? (
                <>
                  <span
                    className={`cockpit-diff-code min-w-0 px-2 ${
                      wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                    }`}
                  >
                    {line.text}
                  </span>
                  {line.kind === "hunk"
                    ? renderQuoteButton(
                        index,
                        "h-[18px] shrink-0 select-none px-1 opacity-0 group-focus-within/diff:opacity-100 group-hover/diff:opacity-100 [@media(hover:none)]:opacity-100",
                      )
                    : null}
                </>
              ) : (
                <>
                  <span className="cockpit-diff-sign w-5 shrink-0 select-none text-center opacity-80">
                    {line.prefix}
                  </span>
                  {highlightedHtml !== undefined ? (
                    <span
                      className={`cockpit-diff-code cockpit-diff-code-hl min-w-0 flex-1 pr-3 ${
                        wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                      }`}
                      dangerouslySetInnerHTML={{ __html: highlightedHtml }}
                    />
                  ) : (
                    <span
                      className={`cockpit-diff-code min-w-0 flex-1 pr-3 ${
                        wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                      }`}
                    >
                      {renderPlainIntraLine(line.text, intraRange, wordMarkClass)}
                    </span>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      {isFoldable ? (
        <button
          type="button"
          onClick={() => setShowFull((prev) => !prev)}
          className="flex w-full cursor-pointer items-center justify-center rounded-b-[calc(var(--radius-card)-1px)] border-t border-[var(--hairline-subtle)] py-1.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {showFull
            ? t("Collapse diff")
            : t("Show full diff ({count} lines)", { count: parsedLines.length })}
        </button>
      ) : null}
      {receipt !== null ? <div className="px-3 pb-2">{receipt}</div> : null}
    </div>
  );
});

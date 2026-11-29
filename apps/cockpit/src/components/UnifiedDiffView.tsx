import { Check, Copy, WrapText } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";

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
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const DIFF_META_PREFIXES = [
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

    if (
      !inHunk &&
      (line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix)))
    ) {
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

export const UnifiedDiffView = memo(function UnifiedDiffView({
  diffStr,
  oldStr,
  newStr,
  fileName,
  onOpenFile,
}: UnifiedDiffViewProps) {
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [wrapped, setWrapped] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showFull, setShowFull] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears pending copy confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const parsedLines = useMemo(
    () => parseUnifiedDiffLines({ diffStr, oldStr, newStr }),
    [diffStr, newStr, oldStr],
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

  if (parsedLines.length === 0) {
    return null;
  }

  const isFoldable = parsedLines.length > DIFF_FOLD_THRESHOLD;
  const visibleLines =
    isFoldable && !showFull ? parsedLines.slice(0, DIFF_FOLD_THRESHOLD) : parsedLines;

  const handleCopy = () => {
    void globalThis.navigator?.clipboard?.writeText(copyPayload).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    });
  };

  return (
    <div className="group/diff overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] shadow-[var(--edge-light)]">
      <div className="flex h-7 items-center justify-between gap-2 px-3 text-[11px] text-[var(--ink-muted)]">
        <div className="flex min-w-0 items-center gap-2">
          {fileName ? (
            onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile(fileName)}
                className="truncate cursor-pointer font-mono text-[var(--ink-secondary)] underline decoration-[var(--hairline-strong)] hover:text-[var(--ink-primary)] hover:decoration-[var(--ink-primary)]"
              >
                {fileName}
              </button>
            ) : (
              <span className="truncate font-mono text-[var(--ink-secondary)]">{fileName}</span>
            )
          ) : (
            <span className="font-mono">diff</span>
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
            onClick={() => setWrapped((prev) => !prev)}
            aria-label="Toggle diff wrap"
            aria-pressed={wrapped}
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              wrapped
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy diff"
            className={`inline-flex h-6 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              copied ? "px-1.5 text-[var(--status-success)]" : "w-6"
            }`}
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--status-success)]" />
                <span>Copied</span>
              </>
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      <div className={`cockpit-diff overflow-auto ${showFull ? "" : "max-h-96"}`}>
        {visibleLines.map((line) => (
          <div key={line.key} className={`cockpit-diff-line ${lineKindClass(line.kind)}`}>
            {diffStr ? (
              <>
                <span className="w-9 shrink-0 select-none px-1.5 text-right tabular-nums text-[var(--ink-muted)]">
                  {line.oldLine ?? ""}
                </span>
                <span className="w-9 shrink-0 select-none border-r border-[var(--hairline-subtle)] px-1.5 text-right tabular-nums text-[var(--ink-muted)]">
                  {line.newLine ?? ""}
                </span>
              </>
            ) : null}
            {line.kind === "hunk" || line.kind === "meta" ? (
              <span
                className={`min-w-0 flex-1 px-2 ${
                  wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                }`}
              >
                {line.text}
              </span>
            ) : (
              <>
                <span className="w-5 shrink-0 select-none text-center opacity-80">
                  {line.prefix}
                </span>
                <span
                  className={`min-w-0 flex-1 pr-3 ${
                    wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                  }`}
                >
                  {line.text.length > 0 ? line.text : " "}
                </span>
              </>
            )}
          </div>
        ))}
      </div>

      {isFoldable ? (
        <button
          type="button"
          onClick={() => setShowFull((prev) => !prev)}
          className="flex w-full cursor-pointer items-center justify-center border-t border-[var(--hairline-subtle)] py-1.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {showFull ? "Collapse diff" : `Show full diff (${parsedLines.length} lines)`}
        </button>
      ) : null}
    </div>
  );
});

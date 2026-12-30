import { Check, Copy, Hash, WrapText } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import {
  sanitizeHtmlFailClosed,
  splitHighlightedCodeLines,
  useHighlightsEngine,
} from "../markdown/highlightedCode.ts";
import { registerCodeBlockSourceText } from "./codeBlockTextRegistry.ts";
import { useCopyFeedback } from "./useTimedFeedback.ts";

const CODE_LINE_COUNT_THRESHOLD = 12;
const CODE_FOLD_THRESHOLD = 40;
const CODE_FOLD_PREVIEW_LINES = 28;
const MAX_HIGHLIGHT_CHARS = 50 * 1024;
const MAX_EXPANDED_CODE_BLOCKS = 256;
const expandedCodeBlocks = new Set<string>();

export function clearCodeBlockExpansion(): void {
  expandedCodeBlocks.clear();
}

function rememberCodeBlockExpansion(key: string, expanded: boolean): void {
  if (expanded) {
    expandedCodeBlocks.delete(key);
    expandedCodeBlocks.add(key);
    if (expandedCodeBlocks.size > MAX_EXPANDED_CODE_BLOCKS) {
      const oldest = expandedCodeBlocks.values().next().value;
      if (oldest !== undefined) expandedCodeBlocks.delete(oldest);
    }
  } else {
    expandedCodeBlocks.delete(key);
  }
}

export const HighlightedCodeBlock = memo(function HighlightedCodeBlock({
  code,
  language,
  streaming = false,
  deferHighlight,
  nestDepth = 0,
  persistenceKey,
  renderPreview,
}: {
  readonly code: string;
  readonly language: string;
  readonly deferHighlight: boolean;
  readonly streaming?: boolean | undefined;
  readonly nestDepth?: number;
  readonly persistenceKey?: string | undefined;
  /** Injected by MarkdownContent, which imports this module. Pass a stable function to keep memo. */
  readonly renderPreview: (markdown: string) => ReactNode;
}) {
  const t = useT("timeline");
  const blockRef = useRef<HTMLDivElement | null>(null);
  const { copied, copy } = useCopyFeedback(1_600);
  const normalizedLang = language.trim().toLowerCase();
  const canPreview =
    !streaming && nestDepth === 0 && (normalizedLang === "markdown" || normalizedLang === "md");
  const [preview, setPreview] = useState(false);
  const previewing = canPreview && preview;
  const [wrappedOverride, setWrappedOverride] = useState<boolean | null>(null);
  const wrapped = wrappedOverride === true;
  const wrapAuto = wrappedOverride === null;
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [expanded, setExpanded] = useState(
    () => persistenceKey !== undefined && expandedCodeBlocks.has(persistenceKey),
  );

  const displayCode = useMemo(() => code.replace(/\n$/u, ""), [code]);
  const allLines = useMemo(() => displayCode.split("\n"), [displayCode]);
  const lineCount = allLines.length;
  const isFoldable = !previewing && !streaming && lineCount >= CODE_FOLD_THRESHOLD;
  const isFolded = isFoldable && !expanded;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers full code text for right-click "Copy code block" even when folded or line-numbered
  useEffect(() => {
    const el = blockRef.current;
    if (!el) return;
    return registerCodeBlockSourceText(el, displayCode);
  }, [displayCode]);
  const visibleLines = useMemo(
    () => (isFolded ? allLines.slice(0, CODE_FOLD_PREVIEW_LINES) : allLines),
    [allLines, isFolded],
  );
  const visibleCode = useMemo(
    () => (isFolded ? visibleLines.join("\n") : displayCode),
    [displayCode, isFolded, visibleLines],
  );
  const activeEngine = useHighlightsEngine(
    !deferHighlight && visibleCode.length <= MAX_HIGHLIGHT_CHARS,
  );

  const highlightedHtml = useMemo(() => {
    if (activeEngine === null || visibleCode.length > MAX_HIGHLIGHT_CHARS) return null;
    try {
      return sanitizeHtmlFailClosed(activeEngine.highlightCodeToHtml(visibleCode, language));
    } catch {
      return null;
    }
  }, [activeEngine, language, visibleCode]);

  const highlightedLineEntries = useMemo(() => {
    if (!showLineNumbers || highlightedHtml === null) return null;
    const slices = splitHighlightedCodeLines(highlightedHtml);
    if (slices === null) return null;
    return slices.map((html, offset) => ({ lineNumber: offset + 1, html }));
  }, [highlightedHtml, showLineNumbers]);

  const rawLineEntries = useMemo(() => {
    if (!showLineNumbers || highlightedLineEntries !== null) return null;
    return visibleLines.map((text, offset) => ({ lineNumber: offset + 1, text }));
  }, [highlightedLineEntries, showLineNumbers, visibleLines]);

  const showLangLabel =
    normalizedLang.length > 0 && normalizedLang !== "plain" && normalizedLang !== "text";
  const showLineCount = lineCount >= CODE_LINE_COUNT_THRESHOLD;
  const actionsPinned =
    previewing || copied || wrapped || showLineNumbers || (isFoldable && expanded);
  const gutterWidthClass = lineCount >= 1000 ? "w-11" : lineCount >= 100 ? "w-9" : "w-7";
  const toggleFold = () =>
    setExpanded((prev) => {
      const next = !prev;
      if (persistenceKey !== undefined) rememberCodeBlockExpansion(persistenceKey, next);
      return next;
    });

  return (
    <div
      ref={blockRef}
      data-code-block="true"
      data-code-folded={isFolded ? "true" : undefined}
      className="group/code my-2.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] shadow-[var(--edge-light)]"
    >
      <div className="cockpit-code-header flex h-7 items-center justify-between px-3 text-[11px] text-[var(--ink-muted)]">
        <span className="flex items-center gap-2 font-mono">
          {showLangLabel ? <span>{normalizedLang}</span> : null}
          {showLineCount ? (
            <span className="tabular-nums">{t("{count} lines", { count: lineCount })}</span>
          ) : null}
        </span>
        <div
          className={`flex items-center gap-1 transition-opacity ${
            actionsPinned
              ? "opacity-100"
              : "opacity-0 group-hover/code:opacity-100 group-focus-within/code:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          {canPreview ? (
            <button
              type="button"
              className="cursor-pointer px-1.5 hover:text-[var(--ink-primary)]"
              onClick={() => setPreview((value) => !value)}
            >
              {previewing ? t("Source") : t("Preview")}
            </button>
          ) : null}
          {!previewing ? (
            <>
              <button
                type="button"
                onClick={() => setShowLineNumbers((prev) => !prev)}
                aria-label={t("Toggle line numbers")}
                aria-pressed={showLineNumbers}
                className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
                  showLineNumbers
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
                }`}
              >
                <Hash className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setWrappedOverride((prev) => !(prev ?? false))}
                aria-label={t("Toggle line wrap")}
                aria-pressed={wrapped}
                className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
                  wrapped
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
                }`}
              >
                <WrapText className="h-3.5 w-3.5" />
              </button>
            </>
          ) : null}
          <button
            type="button"
            onClick={() => copy(displayCode)}
            aria-label={t("Copy code")}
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
          {isFoldable && expanded ? (
            <button
              type="button"
              onClick={toggleFold}
              className="cursor-pointer rounded-[var(--radius-control)] px-1.5 py-0.5 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {t("Collapse")}
            </button>
          ) : null}
        </div>
      </div>

      <div className="relative overflow-hidden rounded-b-[calc(var(--radius-card)-1px)]">
        {previewing ? (
          renderPreview(displayCode)
        ) : showLineNumbers ? (
          <div
            className={`overflow-x-auto px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] text-[var(--ink-prose)] ${
              wrapped
                ? "whitespace-pre-wrap break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre"
                  : "whitespace-pre"
            }`}
          >
            {highlightedLineEntries !== null
              ? highlightedLineEntries.map((entry) => (
                  <div key={`hl-${entry.lineNumber}`} className="flex">
                    <span
                      aria-hidden="true"
                      className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right tabular-nums text-[var(--ink-muted)]`}
                    >
                      {entry.lineNumber}
                    </span>
                    <span
                      className="min-h-[20px] min-w-0 flex-1"
                      dangerouslySetInnerHTML={{ __html: entry.html }}
                    />
                  </div>
                ))
              : (rawLineEntries ?? []).map((entry) => (
                  <div key={`raw-${entry.lineNumber}`} className="flex">
                    <span
                      aria-hidden="true"
                      className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right tabular-nums text-[var(--ink-muted)]`}
                    >
                      {entry.lineNumber}
                    </span>
                    <span className="min-h-[20px] min-w-0 flex-1">{entry.text}</span>
                  </div>
                ))}
          </div>
        ) : highlightedHtml !== null ? (
          <div
            className={`overflow-x-auto px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] [&_pre]:m-0 [&_pre]:border-0 [&_pre]:bg-transparent [&_pre]:p-0 ${
              wrapped
                ? "whitespace-pre-wrap break-words [&_code]:whitespace-pre-wrap [&_code]:break-words [&_pre]:whitespace-pre-wrap [&_pre]:break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
                  : "whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
            }`}
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <pre
            className={`m-0 overflow-x-auto border-0 bg-transparent px-3.5 pt-1 pb-2.5 font-mono text-[13px] leading-[20px] text-[var(--ink-prose)] ${
              wrapped
                ? "whitespace-pre-wrap break-words"
                : wrapAuto
                  ? "cockpit-code-wrap-auto whitespace-pre"
                  : "whitespace-pre"
            }`}
          >
            <code>{visibleCode}</code>
          </pre>
        )}

        {isFolded ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--surface-code)] to-transparent"
          />
        ) : null}
      </div>

      {isFoldable ? (
        <button
          type="button"
          data-code-fold-toggle="true"
          onClick={toggleFold}
          className="flex w-full cursor-pointer items-center justify-center rounded-b-[calc(var(--radius-card)-1px)] border-t border-[var(--hairline-subtle)] py-1.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {expanded ? t("Collapse") : t("Show all {count} lines", { count: lineCount })}
        </button>
      ) : null}
    </div>
  );
});

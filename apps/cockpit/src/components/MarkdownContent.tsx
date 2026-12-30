import {
  Suspense,
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { copyWithFeedback, useTimedFeedback } from "./useTimedFeedback.ts";
import { useLanguage, useT, type Translator } from "../i18n/index.ts";

import { sanitizeHtmlFailClosed } from "../markdown/highlightedCode.ts";
import { createMarkdownSegmentCache } from "../markdown/markdownSegmentCache.ts";
import {
  INLINE_MEDIA_CONTAINERS,
  createBlockParser,
  enhanceSanitizedHtml,
  growingCodeBlock,
  type MarkdownSegment,
} from "../markdown/markdownSegments.ts";
import { getCachedMarkdownSanitizer } from "../markdown/sanitizeBridge.ts";
import {
  getCachedWordsMarkdown,
  loadWordsMarkdown,
  type WordsMarkdownEngine,
} from "../markdown/wordsBridge.ts";
import {
  parseMarkdownLinkTarget,
  resolvePreferredEditor,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { registerSessionTeardown } from "../state/store/sessionTeardown.ts";
import "../styles/prose.css";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";
import { HighlightedCodeBlock, clearCodeBlockExpansion } from "./MarkdownCodeBlock.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

/** @public Kept for callers from before the split into markdownSegments.ts. */
export { splitSanitizedHtmlSegments } from "../markdown/markdownSegments.ts";

const MermaidDiagram = retryableLazy(() =>
  import("./MermaidDiagram.tsx").then((mod) => ({ default: mod.MermaidDiagram })),
);

const STREAM_RENDER_INTERVAL_MS = 80;
const STREAM_COALESCE_THRESHOLD = 256;
const cacheMarkdownSegments = createMarkdownSegmentCache();

function clearMarkdownCaches(): void {
  cacheMarkdownSegments.clear();
  clearCodeBlockExpansion();
}

registerSessionTeardown(clearMarkdownCaches);

let wordsPrefetchStarted = false;
let cancelWordsPrefetch: (() => void) | undefined;
let wordsPrefetchUsers = 0;

export function resetMarkdownContentStateForTest(): void {
  clearMarkdownCaches();
  const cancel = cancelWordsPrefetch;
  cancelWordsPrefetch = undefined;
  wordsPrefetchUsers = 0;
  wordsPrefetchStarted = false;
  if (cancel !== undefined) {
    try {
      cancel();
    } catch {
      // The test may have restored the idle-callback globals before the reset hook runs.
    }
  }
}

export function scheduleWordsMarkdownPrefetch() {
  if (wordsPrefetchStarted || getCachedWordsMarkdown() !== null) return;
  wordsPrefetchUsers += 1;
  if (cancelWordsPrefetch === undefined) {
    const prefetch = () => {
      wordsPrefetchStarted = true;
      cancelWordsPrefetch = undefined;
      if (getCachedWordsMarkdown() === null) {
        void loadWordsMarkdown().catch(() => {
          wordsPrefetchStarted = false;
        });
      }
    };
    if (
      typeof window.requestIdleCallback === "function" &&
      typeof window.cancelIdleCallback === "function"
    ) {
      const id = window.requestIdleCallback(prefetch);
      cancelWordsPrefetch = () => window.cancelIdleCallback(id);
    } else {
      const id = window.setTimeout(prefetch, 0);
      cancelWordsPrefetch = () => window.clearTimeout(id);
    }
  }
  return () => {
    wordsPrefetchUsers -= 1;
    if (wordsPrefetchUsers === 0) {
      cancelWordsPrefetch?.();
      cancelWordsPrefetch = undefined;
    }
  };
}

export interface MarkdownContentProps {
  readonly markdown: string;
  readonly nestDepth?: number;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly allowLocalMedia?: boolean | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly compact?: boolean | undefined;
  readonly streaming?: boolean | undefined;
  readonly caretColorVar?: string | undefined;
  readonly className?: string | undefined;
}

function alignedTableText(table: HTMLTableElement): string {
  const widths: number[] = [];
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell, index) => {
      const text = cell.textContent.trim().replace(/\s+/gu, " ");
      // A single long cell should not multiply into megabytes of padding.
      widths[index] = Math.max(widths[index] ?? 0, Math.min(120, text.length));
      return text;
    }),
  );
  return rows
    .map((row) =>
      row
        .map((cell, index) => cell.padEnd(widths[index] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function MarkdownTableBlock({
  html,
  children,
}: {
  readonly html: string;
  readonly children?: ReactNode;
}) {
  const t = useT("timeline");
  const displayHtml = useMemo(() => enhanceSanitizedHtml(html, false), [html]);
  const { feedback, showFeedback } = useTimedFeedback<string>(1_500);
  const copy = async (format: "text" | "html") => {
    // Copy the sanitized source before the UI adds controls or mints signed media URLs.
    const template = document.createElement("template");
    template.innerHTML = html;
    const table = template.content.querySelector("table");
    if (!table) return;
    for (const image of table.querySelectorAll("img")) image.replaceWith(image.alt);
    const text = alignedTableText(table);
    const copied = () => showFeedback(format);
    if (format === "text") return copyWithFeedback(text, copied);
    const markup = sanitizeHtmlFailClosed(table.outerHTML);
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([markup], { type: "text/html" }),
            "text/plain": new Blob([text], { type: "text/plain" }),
          }),
        ]);
        copied();
        return;
      } catch {
        // Some WebKit versions expose write() but reject rich clipboard items.
      }
    }
    return copyWithFeedback(markup, copied);
  };
  return (
    <div className="group/table relative">
      <div className="md-table-actions text-2xs text-[var(--ink-muted)] opacity-0 transition-opacity group-hover/table:opacity-100 group-focus-within/table:opacity-100 [@media(hover:none)]:opacity-100">
        {(["text", "html"] as const).map((format) => (
          <button
            key={format}
            type="button"
            className="cursor-pointer hover:text-[var(--ink-primary)]"
            onClick={() => void copy(format)}
          >
            {feedback === format
              ? t("Copied")
              : format === "html"
                ? t("Copy HTML")
                : t("Copy text")}
          </button>
        ))}
      </div>
      {children ? (
        <div className="md-table-scroll">
          <table>{children}</table>
        </div>
      ) : (
        <div className="md-table-scroll" dangerouslySetInnerHTML={{ __html: displayHtml }} />
      )}
    </div>
  );
}

function renderCodePreview(markdown: string): ReactNode {
  return (
    <MarkdownContent
      markdown={markdown}
      nestDepth={1}
      allowLocalMedia={false}
      className="border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2"
    />
  );
}

interface DetailsToggleController {
  readonly overrides: ReadonlyMap<string, boolean> | undefined;
  readonly onToggle: (key: string, open: boolean) => void;
}

function renderSegment(
  segment: MarkdownSegment,
  streaming: boolean,
  nestDepth: number,
  t: Translator,
  identity?: { readonly threadId: string; readonly messageId: string },
  codeBlockScope?: string,
  growingBlock?: MarkdownSegment,
  details?: DetailsToggleController,
  inline = false,
): ReactNode {
  if (segment.kind === "table") {
    return (
      <MarkdownTableBlock key={segment.key} html={segment.html}>
        {segment.children?.map((child) =>
          renderSegment(
            child,
            streaming,
            nestDepth,
            t,
            identity,
            codeBlockScope,
            growingBlock,
            details,
          ),
        )}
      </MarkdownTableBlock>
    );
  }
  if (segment.kind === "code") {
    return segment.language.toLowerCase() === "mermaid" ? (
      <PanelErrorBoundary key={segment.key} panelName={t("Mermaid diagram")} inline={true}>
        <Suspense fallback={null}>
          <MermaidDiagram source={segment.code} streaming={streaming} />
        </Suspense>
      </PanelErrorBoundary>
    ) : (
      <HighlightedCodeBlock
        key={segment.key}
        code={segment.code}
        deferHighlight={segment === growingBlock}
        language={segment.language}
        nestDepth={nestDepth}
        streaming={streaming}
        persistenceKey={
          codeBlockScope !== undefined ? `${codeBlockScope}\0${segment.key}` : undefined
        }
        renderPreview={renderCodePreview}
      />
    );
  }

  if (segment.kind === "checkbox") {
    return (
      <input
        key={segment.key}
        type="checkbox"
        checked={segment.checked}
        disabled
        tabIndex={-1}
        aria-label={segment.checked ? t("Completed task") : t("Incomplete task")}
      />
    );
  }

  if (segment.kind === "local-media") {
    return identity ? (
      <LocalMediaEmbed
        key={JSON.stringify([segment.key, identity.threadId, identity.messageId, segment.path])}
        {...identity}
        path={segment.path}
        mediaKind={segment.mediaKind}
        alt={segment.alt}
        streaming={streaming}
      />
    ) : (
      <span key={segment.key}>{segment.alt}</span>
    );
  }

  if (segment.kind === "html") {
    const Tag = inline ? "span" : "div";
    return <Tag key={segment.key} dangerouslySetInnerHTML={{ __html: segment.html }} />;
  }

  const Tag = segment.tag;
  const openProp =
    Tag === "details"
      ? (details?.overrides?.get(segment.key) ?? (segment.open ? true : undefined))
      : segment.open;
  const props = {
    start: segment.start,
    open: openProp,
    href: segment.href,
    target: segment.target,
    rel: segment.rel,
    ...(Tag === "details" && details
      ? {
          onToggle: (event: SyntheticEvent<HTMLElement>) => {
            if (event.currentTarget instanceof HTMLDetailsElement) {
              details.onToggle(segment.key, event.currentTarget.open);
            }
          },
        }
      : {}),
    ...segment.cell,
  };
  const single = segment.children.length === 1 ? segment.children[0] : undefined;
  const element =
    single?.kind === "html" ? (
      <Tag key={segment.key} {...props} dangerouslySetInnerHTML={{ __html: single.html }} />
    ) : (
      <Tag key={segment.key} {...props}>
        {segment.children.map((child) =>
          renderSegment(
            child,
            streaming,
            nestDepth,
            t,
            identity,
            codeBlockScope,
            growingBlock,
            details,
            INLINE_MEDIA_CONTAINERS.has(Tag),
          ),
        )}
      </Tag>
    );
  return Tag === "table" ? (
    <div className="md-table-scroll" key={segment.key}>
      {element}
    </div>
  ) : (
    element
  );
}

// Native word selection stops at spaces, dots and hyphens, so a double-click takes the whole snippet.
function selectInlineCode(event: MouseEvent<HTMLElement>) {
  const code = (event.target as Element).closest("code");
  if (code === null || code.closest("pre") !== null) return;
  event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(code);
}

function useStreamingMarkdown(source: string, scope: string | null) {
  const [frame, setFrame] = useState({ scope, text: source });
  const flush = useEffectEvent(() => setFrame({ scope, text: source }));
  const pending = scope !== null && frame.scope === scope && frame.text !== source ? frame : null;
  // Sample the latest committed source without restarting the timer on every token.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(flush, STREAM_RENDER_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  if (frame.scope !== scope) setFrame({ scope, text: source });
  return pending?.text ?? source;
}

export const MarkdownContent = memo(function MarkdownContent(props: MarkdownContentProps) {
  const { markdown: source, streaming, threadId, messageId } = props;
  const coalesce =
    streaming && (source.length >= STREAM_COALESCE_THRESHOLD || /`{3}|~{3}/u.test(source));
  const markdown = useStreamingMarkdown(
    source,
    coalesce ? `${threadId ?? ""}\0${messageId ?? ""}` : null,
  );
  return <MarkdownBody {...props} markdown={markdown} />;
});

const MarkdownBody = memo(function MarkdownBody({
  markdown,
  nestDepth = 0,
  threadId,
  messageId,
  allowLocalMedia = false,
  projectRoot,
  onOpenImage,
  compact,
  streaming,
  caretColorVar,
  className,
}: MarkdownContentProps) {
  const t = useT("timeline");
  const language = useLanguage();
  const [wordsEngine, setWordsEngine] = useState<WordsMarkdownEngine | null>(() =>
    getCachedWordsMarkdown(),
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- loads the lazy @pierre/words WASM markdown renderer off the initial bundle on cold first mount
  useEffect(() => {
    if (wordsEngine !== null) return;
    let cancelled = false;
    void loadWordsMarkdown()
      .then((engine) => {
        if (!cancelled) setWordsEngine(engine);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [wordsEngine]);

  const activeEngine = wordsEngine ?? getCachedWordsMarkdown();

  const [parseBlocks] = useState(createBlockParser);
  const parsed = useMemo(() => {
    if (activeEngine === null) return null;
    try {
      if (streaming) {
        return parseBlocks(activeEngine, markdown, allowLocalMedia, language, true);
      }
      const parse = () =>
        parseBlocks(activeEngine, markdown, allowLocalMedia, language, false).segments;
      if (getCachedMarkdownSanitizer() === null) {
        return { segments: parse(), openTrailingFence: false };
      }
      // Rendering and sanitization are page-wide. Project roots only resolve links on click.
      return {
        segments: cacheMarkdownSegments(
          markdown,
          `words-default:${language}`,
          false,
          allowLocalMedia,
          parse,
        ),
        openTrailingFence: false,
      };
    } catch {
      return null;
    }
  }, [activeEngine, markdown, parseBlocks, streaming, allowLocalMedia, language]);
  const segments = parsed?.segments ?? null;

  const detailsScope = threadId || messageId ? `${threadId ?? ""}\0${messageId ?? ""}` : null;
  const [detailsState, setDetailsState] = useState<{
    readonly scope: string | null;
    readonly overrides: ReadonlyMap<string, boolean>;
  }>(() => ({ scope: detailsScope, overrides: new Map() }));
  if (detailsState.scope !== detailsScope) {
    setDetailsState({ scope: detailsScope, overrides: new Map() });
  }
  const detailsController: DetailsToggleController = {
    overrides: detailsState.scope === detailsScope ? detailsState.overrides : undefined,
    onToggle: (key, open) => {
      setDetailsState((prev) => {
        if (prev.scope === detailsScope && prev.overrides.get(key) === open) return prev;
        const next = new Map(prev.scope === detailsScope ? prev.overrides : undefined);
        next.set(key, open);
        return { scope: detailsScope, overrides: next };
      });
    },
  };

  const identity = allowLocalMedia && threadId && messageId ? { threadId, messageId } : undefined;
  const codeBlockScope = threadId && messageId ? `${threadId}\0${messageId}` : undefined;

  const rootClassName = ["cockpit-prose", compact ? "cockpit-prose-compact" : "", className ?? ""]
    .filter((token) => token.length > 0)
    .join(" ");

  const streamStyle =
    streaming && caretColorVar
      ? ({
          "--stream-caret": caretColorVar.startsWith("--")
            ? `var(${caretColorVar})`
            : caretColorVar,
        } as CSSProperties)
      : undefined;

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target || target.closest(".cockpit-prose") !== event.currentTarget) return;

    const imageEl = target.closest("img");
    if (imageEl && onOpenImage && !imageEl.closest("a[href]")) {
      const allImgs = Array.from(event.currentTarget.querySelectorAll("img[src]"));
      const gallery: LightboxImage[] = [];
      let clickedIndex = -1;
      for (const img of allImgs) {
        const src = img.getAttribute("src");
        if (!src) continue;
        if (img === imageEl) {
          clickedIndex = gallery.length;
        }
        gallery.push({ src, name: img.getAttribute("alt") || t("Image") });
      }
      if (gallery.length > 0 && clickedIndex >= 0) {
        onOpenImage(gallery, clickedIndex);
      }
      return;
    }

    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return;

    const parsed = parseMarkdownLinkTarget(rawHref, projectRoot);
    if (parsed.kind === "ignore") {
      if (!/^mailto:/i.test(rawHref.trim())) {
        event.preventDefault();
      }
      return;
    }
    event.preventDefault();

    const { selectThread, openInEditor, openExternal, serverConfig } = useCockpitStore.getState();
    if (parsed.kind === "thread") {
      selectThread(parsed.threadId);
      return;
    }
    if (parsed.kind === "editor") {
      const editor = resolvePreferredEditor(serverConfig.config?.availableEditors);
      void openInEditor({
        editor,
        cwd: parsed.path,
        ...(parsed.line !== undefined || parsed.column !== undefined
          ? {
              position: {
                ...(parsed.line === undefined ? {} : { line: parsed.line }),
                ...(parsed.column === undefined ? {} : { column: parsed.column }),
              },
            }
          : {}),
        ...(projectRoot ? { projectRoot } : {}),
      }).catch(() => undefined);
      return;
    }
    void openExternal(parsed.url).catch(() => undefined);
  };

  if (segments === null) {
    return (
      <div
        className={`${rootClassName} whitespace-pre-wrap text-[var(--ink-prose)]`}
        data-streaming={streaming ? "true" : undefined}
        style={streamStyle}
      >
        {markdown}
      </div>
    );
  }

  const growingBlock = streaming
    ? growingCodeBlock(segments, parsed?.openTrailingFence ?? false)
    : undefined;
  return (
    <div
      className={rootClassName}
      data-streaming={streaming ? "true" : undefined}
      style={streamStyle}
      onClick={handleClick}
      onDoubleClick={selectInlineCode}
    >
      {segments.map((segment) =>
        renderSegment(
          segment,
          Boolean(streaming),
          nestDepth,
          t,
          identity,
          codeBlockScope,
          growingBlock,
          detailsController,
        ),
      )}
    </div>
  );
});

import type {
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2FileChangeTurnItem,
  WireOrchestrationV2FileSearchTurnItem,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2TodoListTurnItem,
  WireOrchestrationV2WebSearchTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  CircleDashed,
  Copy,
  ExternalLink,
  Minus,
  RefreshCw,
  WrapText,
} from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  getCachedAnsiRenderer,
  hasAnsiEscape,
  loadAnsiRenderer,
  type AnsiRenderer,
} from "../markdown/highlightBridge.ts";
import { resolvePreferredEditor, type LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatElapsedDuration } from "../state/elapsedTimer.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { retryableLazy } from "./PanelErrorBoundary.tsx";

const UnifiedDiffView = retryableLazy(() =>
  import("./UnifiedDiffView.tsx").then((mod) => ({ default: mod.UnifiedDiffView })),
);

const EXPANDED_PANEL_CLASS =
  "mt-1 ml-7 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2.5 shadow-[var(--edge-light)]";

function relativizePath(rawPath: string, projectRoot?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !projectRoot) return trimmed;
  const normRoot = projectRoot.replace(/[\\/]+$/u, "");
  if (normRoot.length === 0) return trimmed;
  if (trimmed === normRoot) return ".";
  if (trimmed.startsWith(`${normRoot}/`) || trimmed.startsWith(`${normRoot}\\`)) {
    return trimmed.slice(normRoot.length + 1);
  }
  return trimmed;
}

function splitPathParts(displayPath: string): { readonly dir: string; readonly base: string } {
  const lastSep = Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\"));
  if (lastSep === -1) return { dir: "", base: displayPath };
  return {
    dir: displayPath.slice(0, lastSep + 1),
    base: displayPath.slice(lastSep + 1),
  };
}

function SplitFilePath({
  path,
  suffix,
  className,
}: {
  readonly path: string;
  readonly suffix?: string | undefined;
  readonly className?: string | undefined;
}) {
  const { dir, base } = splitPathParts(path);
  return (
    <span className={`inline-flex min-w-0 items-baseline font-mono text-xs ${className ?? ""}`}>
      {dir ? <span className="min-w-0 truncate text-[var(--ink-muted)]">{dir}</span> : null}
      <span className="shrink-0 text-[var(--ink-primary)]">
        {base}
        {suffix ?? ""}
      </span>
    </span>
  );
}

function computeItemDurationMs(item: {
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}): number | null {
  if (!item.startedAt || !item.completedAt) return null;
  const start = Date.parse(item.startedAt);
  const end = Date.parse(item.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function formatDurationMeta(ms: number): string {
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(1).replace(/\.0$/u, "")}s`;
  }
  return formatElapsedDuration(0, ms);
}

function useCopyState() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending copy confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copy = useCallback((text: string) => {
    void globalThis.navigator?.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1_500);
    });
  }, []);

  return { copied, copy };
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatHostname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).hostname.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

function renderHighlightedPreview(preview: string, query: string | undefined) {
  const trimmedQuery = query?.trim() ?? "";
  if (trimmedQuery.length < 2) {
    return preview;
  }
  const lowerPreview = preview.toLowerCase();
  const lowerQuery = trimmedQuery.toLowerCase();
  const firstIdx = lowerPreview.indexOf(lowerQuery);
  if (firstIdx === -1) {
    return preview;
  }

  const parts: Array<{ readonly text: string; readonly match: boolean; readonly key: number }> = [];
  let cursor = 0;
  let matchIdx = firstIdx;
  let seq = 0;
  while (matchIdx !== -1 && seq < 16) {
    if (matchIdx > cursor) {
      parts.push({ text: preview.slice(cursor, matchIdx), match: false, key: seq++ });
    }
    parts.push({
      text: preview.slice(matchIdx, matchIdx + trimmedQuery.length),
      match: true,
      key: seq++,
    });
    cursor = matchIdx + trimmedQuery.length;
    matchIdx = lowerPreview.indexOf(lowerQuery, cursor);
  }
  if (cursor < preview.length) {
    parts.push({ text: preview.slice(cursor), match: false, key: seq++ });
  }

  return parts.map((part) =>
    part.match ? (
      <mark
        key={part.key}
        className="rounded-[2px] bg-[var(--status-needs-you-surface)] px-0.5 text-[var(--ink-primary)]"
      >
        {part.text}
      </mark>
    ) : (
      <span key={part.key}>{part.text}</span>
    ),
  );
}

function formatOperationBadge(operation: string): {
  readonly code: string;
  readonly className: string;
} {
  const lower = operation.trim().toLowerCase();
  if (lower === "a" || lower.startsWith("add") || lower.startsWith("create")) {
    return {
      code: "A",
      className: "bg-[var(--status-success-surface)] text-[var(--status-success)]",
    };
  }
  if (lower === "d" || lower.startsWith("del") || lower.startsWith("rem")) {
    return {
      code: "D",
      className: "bg-[var(--status-failed-surface)] text-[var(--status-failed)]",
    };
  }
  if (lower === "r" || lower.startsWith("ren") || lower.startsWith("mov")) {
    return {
      code: "R",
      className: "bg-[var(--status-merged)]/15 text-[var(--status-merged)]",
    };
  }
  return {
    code: "M",
    className: "bg-[var(--status-working-surface)] text-[var(--status-working)]",
  };
}

function TodoStepIcon({ status }: { readonly status: WireOrchestrationV2PlanStep["status"] }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />;
    case "running":
      return <CircleDashed className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />;
    case "failed":
      return <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />;
    case "skipped":
      return <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />;
    case "pending":
      return (
        <span
          aria-hidden="true"
          className="mt-0.5 inline-block h-3 w-3 shrink-0 rounded-full border-[1.5px] border-[var(--hairline-strong)]"
        />
      );
  }
}

function ViewedImagePreview({
  threadId,
  path,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly path: string;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [url, setUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const tokenRef = useRef(0);
  const fileName = path.split(/[\\/]/u).at(-1) || path;

  const fetchImageUrl = useCallback(() => {
    const token = ++tokenRef.current;
    void mintAssetUrl({
      resource: {
        _tag: "media-file",
        threadId,
        path,
      },
    })
      .then((result) => {
        if (tokenRef.current === token) {
          setUrl(result.relativeUrl);
          setLoadError(null);
        }
      })
      .catch((error: unknown) => {
        if (tokenRef.current === token) {
          setUrl(null);
          setLoadError(error instanceof Error ? error.message : "Failed to load image");
        }
      });
  }, [mintAssetUrl, path, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints signed media asset URL when expanded image preview mounts
  useEffect(() => {
    fetchImageUrl();
    return () => {
      tokenRef.current += 1;
    };
  }, [fetchImageUrl]);

  if (loadError !== null) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/30 bg-[var(--status-failed-surface)]/40 px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
      >
        <span className="truncate">
          Could not load {fileName}: {loadError}
        </span>
        <button
          type="button"
          onClick={() => {
            setLoadError(null);
            fetchImageUrl();
          }}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
        >
          <RefreshCw className="h-3 w-3" />
          Retry
        </button>
      </div>
    );
  }

  if (url === null) {
    return (
      <p className="font-mono text-2xs text-[var(--ink-muted)]">Loading image {fileName}...</p>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenImage([{ src: url, name: fileName, sourcePath: path }], 0)}
      className="block cursor-pointer overflow-hidden rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] hover:border-[var(--hairline-strong)]"
    >
      <img
        src={url}
        alt={fileName}
        onError={() => {
          setUrl(null);
          setLoadError("Image failed to decode");
        }}
        className="max-h-60 max-w-full object-contain"
      />
    </button>
  );
}

function CommandExecutionExpanded({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2CommandExecutionTurnItem;
}) {
  const subscribeCommandOutput = useCockpitStore((state) => state.subscribeCommandOutput);
  const unsubscribeCommandOutput = useCockpitStore((state) => state.unsubscribeCommandOutput);
  const liveOutput = useCockpitStore((state) => state.commandOutputsByItemId[item.id] ?? null);

  const [wrapped, setWrapped] = useState(false);
  const [ansiRenderer, setAnsiRenderer] = useState<AnsiRenderer | null>(() =>
    getCachedAnsiRenderer(),
  );
  const cmdCopy = useCopyState();
  const outCopy = useCopyState();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const followTailRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to live command output stream only while row is expanded
  useEffect(() => {
    subscribeCommandOutput(threadId, item.id);
    return () => {
      unsubscribeCommandOutput(item.id);
    };
  }, [item.id, subscribeCommandOutput, threadId, unsubscribeCommandOutput]);

  const text = liveOutput?.text ?? item.output ?? "";
  const isTruncated = liveOutput?.truncated ?? false;
  const droppedLines = liveOutput?.droppedLines;
  const isRunning =
    item.status === "running" || item.status === "pending" || Boolean(liveOutput?.running);
  const isLoadingOmitted = text.length === 0 && Boolean(item.outputOmitted) && liveOutput === null;
  const containsAnsi = text.length > 0 && hasAnsiEscape(text);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lazily loads WASM ANSI renderer only when command output contains ANSI escapes
  useEffect(() => {
    if (!containsAnsi || ansiRenderer !== null) return;
    let cancelled = false;
    void loadAnsiRenderer()
      .then((renderer) => {
        if (!cancelled) setAnsiRenderer(renderer);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ansiRenderer, containsAnsi]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins terminal output tail to bottom before paint while command is actively streaming
  useLayoutEffect(() => {
    if (!isRunning || !followTailRef.current || text.length === 0) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [isRunning, text.length]);

  const activeAnsiRenderer = ansiRenderer ?? getCachedAnsiRenderer();
  const ansiHtml = useMemo(() => {
    if (!containsAnsi || activeAnsiRenderer === null) return null;
    try {
      return activeAnsiRenderer.renderAnsiToHtml(text);
    } catch {
      return null;
    }
  }, [activeAnsiRenderer, containsAnsi, text]);

  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    followTailRef.current = distance <= 12;
  };

  const durationMs = computeItemDurationMs(item);
  const isStopped = item.status === "cancelled" || item.status === "interrupted";
  const failed =
    item.status === "failed" ||
    item.outputIndicatesFailure ||
    (item.exitCode !== undefined && item.exitCode !== 0);

  return (
    <div className="mt-1 ml-7 overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] shadow-[var(--edge-light)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-1.5">
        <div className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ink-primary)]">
          <span className="select-none text-[var(--ink-muted)]">$ </span>
          <span>{item.input}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => cmdCopy.copy(item.input)}
            aria-label="Copy command"
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {cmdCopy.copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {cmdCopy.copied ? "Copied" : "Copy cmd"}
          </button>
          <button
            type="button"
            onClick={() => setWrapped((prev) => !prev)}
            aria-pressed={wrapped}
            aria-label="Toggle output wrap"
            className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              wrapped
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <WrapText className="h-3 w-3" />
            Wrap
          </button>
          {text.length > 0 ? (
            <button
              type="button"
              onClick={() => outCopy.copy(text)}
              aria-label="Copy command output"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {outCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {outCopy.copied ? "Copied" : "Copy output"}
            </button>
          ) : null}
        </div>
      </div>

      {isTruncated ? (
        <div className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-3 py-1 font-mono text-2xs text-[var(--ink-muted)]">
          {droppedLines !== undefined && droppedLines > 0
            ? `Earlier ${droppedLines} lines truncated · showing live tail`
            : "Earlier output truncated · showing live tail"}
        </div>
      ) : null}

      <div
        ref={bodyRef}
        onScroll={handleBodyScroll}
        className="max-h-[360px] overflow-auto px-3 py-2 font-mono text-xs leading-[18px] text-[var(--ink-secondary)]"
      >
        {text.length > 0 ? (
          ansiHtml !== null ? (
            <div
              className={`[&_pre]:m-0 [&_pre]:border-0 [&_pre]:bg-transparent [&_pre]:p-0 ${
                wrapped
                  ? "whitespace-pre-wrap break-words [&_code]:whitespace-pre-wrap [&_code]:break-words [&_pre]:whitespace-pre-wrap [&_pre]:break-words"
                  : "whitespace-pre [&_code]:whitespace-pre [&_pre]:whitespace-pre"
              }`}
              dangerouslySetInnerHTML={{ __html: ansiHtml }}
            />
          ) : (
            <div className={wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"}>
              {text}
            </div>
          )
        ) : (
          <p className="text-2xs text-[var(--ink-muted)]">
            {isLoadingOmitted
              ? "Loading output..."
              : isRunning
                ? "Waiting for output..."
                : "No output."}
          </p>
        )}
      </div>

      {!isRunning || item.exitCode !== undefined || durationMs !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] px-3 py-1 font-mono text-2xs text-[var(--ink-muted)]">
          <span className="flex items-center gap-1.5">
            {isStopped ? (
              <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]">
                stopped
              </span>
            ) : item.exitCode !== undefined ? (
              <span className={failed ? "text-[var(--status-failed)]" : "text-[var(--ink-muted)]"}>
                exit {item.exitCode}
              </span>
            ) : failed ? (
              <span className="text-[var(--status-failed)]">failed</span>
            ) : (
              <span>{item.status}</span>
            )}
            {durationMs !== null && durationMs >= 1_000 ? (
              <span className="tabular-nums">· {formatDurationMeta(durationMs)}</span>
            ) : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function DynamicToolExpanded({
  threadId,
  item,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2DynamicToolTurnItem;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const [hydrateError, setHydrateError] = useState<string | null>(null);
  const [hydratedOnce, setHydratedOnce] = useState(false);
  const tokenRef = useRef(0);
  const inputCopy = useCopyState();
  const outputCopy = useCopyState();

  const requestHydration = useCallback(() => {
    const token = ++tokenRef.current;
    void getTurnItem(threadId, item.id)
      .then(() => {
        if (tokenRef.current === token) {
          setHydrateError(null);
          setHydratedOnce(true);
        }
      })
      .catch((error: unknown) => {
        if (tokenRef.current === token) {
          setHydrateError(error instanceof Error ? error.message : "Failed to load tool output");
          setHydratedOnce(true);
        }
      });
  }, [getTurnItem, item.id, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates omitted tool output on demand when expanded
  useEffect(() => {
    if (!item.outputOmitted) return;
    requestHydration();
    return () => {
      tokenRef.current += 1;
    };
  }, [item.outputOmitted, requestHydration]);

  const formattedInput = formatJsonPreview(item.input);
  const formattedOutput = formatJsonPreview(item.output);
  const hydrating = Boolean(item.outputOmitted) && !hydratedOnce && hydrateError === null;

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      {item.viewedImagePath ? (
        <ViewedImagePreview
          threadId={threadId}
          path={item.viewedImagePath}
          onOpenImage={onOpenImage}
        />
      ) : null}
      {formattedInput ? (
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
              Input
            </p>
            <button
              type="button"
              onClick={() => inputCopy.copy(formattedInput)}
              aria-label="Copy tool input"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {inputCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {inputCopy.copied ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="max-h-48 overflow-auto rounded-[var(--radius-control)] bg-[var(--surface-canvas)] p-2 font-mono text-2xs text-[var(--ink-secondary)]">
            {formattedInput}
          </pre>
        </div>
      ) : null}
      {hydrating && !formattedOutput ? (
        <p className="font-mono text-2xs text-[var(--ink-muted)]">Loading tool output...</p>
      ) : hydrateError !== null && !formattedOutput ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--status-failed-surface)]/40 px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
        >
          <span className="truncate">{hydrateError}</span>
          <button
            type="button"
            onClick={() => {
              setHydrateError(null);
              setHydratedOnce(false);
              requestHydration();
            }}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs text-[var(--ink-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            Retry
          </button>
        </div>
      ) : formattedOutput ? (
        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
              Output
            </p>
            <button
              type="button"
              onClick={() => outputCopy.copy(formattedOutput)}
              aria-label="Copy tool output"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {outputCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {outputCopy.copied ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="max-h-56 overflow-auto rounded-[var(--radius-control)] bg-[var(--surface-canvas)] p-2 font-mono text-2xs text-[var(--ink-secondary)]">
            {formattedOutput}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function SubagentExpanded({
  threadId,
  item,
  projectRoot,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2SubagentTurnItem;
  readonly projectRoot?: string | null | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates omitted subagent prompt/result on demand when expanded
  useEffect(() => {
    if (!item.promptOmitted && !item.resultOmitted) return;
    void getTurnItem(threadId, item.id).catch(() => undefined);
  }, [getTurnItem, item.id, item.promptOmitted, item.resultOmitted, threadId]);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      {item.progress ? (
        <p className="font-mono text-2xs text-[var(--ink-secondary)]">{item.progress}</p>
      ) : null}
      {item.prompt ? (
        <div>
          <p className="mb-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
            Brief
          </p>
          <div className="rounded-[var(--radius-control)] bg-[var(--surface-canvas)] p-2 text-xs text-[var(--ink-secondary)]">
            <MarkdownContent
              markdown={item.prompt}
              compact={true}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        </div>
      ) : null}
      {item.result ? (
        <div>
          <p className="mb-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
            Result
          </p>
          <div className="rounded-[var(--radius-control)] bg-[var(--surface-canvas)] p-2 text-xs text-[var(--ink-primary)]">
            <MarkdownContent
              markdown={item.result}
              compact={true}
              projectRoot={projectRoot}
              onOpenImage={onOpenImage}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FileChangeExpanded({
  item,
  projectRoot,
}: {
  readonly item: WireOrchestrationV2FileChangeTurnItem;
  readonly projectRoot?: string | null | undefined;
}) {
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);

  const openPath = (path: string) => {
    const editor = resolvePreferredEditor(availableEditors);
    void openInEditor({
      editor,
      cwd: path,
      ...(projectRoot ? { projectRoot } : {}),
    }).catch(() => undefined);
  };

  const relMainPath = relativizePath(item.fileName, projectRoot);
  const extraChanges = useMemo(() => {
    const seen = new Set<string>([item.fileName, relMainPath]);
    return (item.changes ?? []).filter((change) => {
      const rel = relativizePath(change.path, projectRoot);
      if (change.oldPath) return true;
      if (seen.has(change.path) || seen.has(rel)) return false;
      seen.add(change.path);
      seen.add(rel);
      return true;
    });
  }, [item.changes, item.fileName, projectRoot, relMainPath]);

  const hasDiffPayload = Boolean(item.diffStr || item.oldStr || item.newStr);

  return (
    <div className="mt-1 ml-7 space-y-2 text-xs">
      {!hasDiffPayload || extraChanges.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2.5 py-2">
          {!hasDiffPayload ? (
            <button
              type="button"
              onClick={() => openPath(item.fileName)}
              className="cursor-pointer font-mono text-2xs text-[var(--ink-primary)] underline decoration-[var(--hairline-strong)] hover:decoration-[var(--ink-primary)]"
            >
              {relMainPath}
            </button>
          ) : null}
          {extraChanges.map((change) => {
            const badge = formatOperationBadge(change.operation);
            const relChangePath = relativizePath(change.path, projectRoot);
            const relOldPath = change.oldPath ? relativizePath(change.oldPath, projectRoot) : null;
            return (
              <button
                key={`${change.operation}:${change.oldPath ?? ""}:${change.path}`}
                type="button"
                onClick={() => openPath(change.path)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--surface-canvas)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                <span className={`rounded-[2px] px-1 font-semibold ${badge.className}`}>
                  {badge.code}
                </span>
                <span>{relOldPath ? `${relOldPath} → ${relChangePath}` : relChangePath}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {hasDiffPayload ? (
        <Suspense
          fallback={
            <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 font-mono text-2xs text-[var(--ink-muted)]">
              Loading diff...
            </div>
          }
        >
          <UnifiedDiffView
            diffStr={item.diffStr}
            oldStr={item.oldStr}
            newStr={item.newStr}
            fileName={relMainPath}
            onOpenFile={() => openPath(item.fileName)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function FileSearchExpanded({
  item,
  projectRoot,
}: {
  readonly item: WireOrchestrationV2FileSearchTurnItem;
  readonly projectRoot?: string | null | undefined;
}) {
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const results = item.results ?? [];
  const visibleResults = results.slice(0, 40);

  return (
    <div
      className={`${EXPANDED_PANEL_CLASS} max-h-72 space-y-0.5 overflow-y-auto font-mono text-2xs`}
    >
      {visibleResults.length === 0 ? (
        <p className="px-1.5 py-1 text-[var(--ink-muted)]">No matches found.</p>
      ) : (
        visibleResults.map((result) => {
          const relPath = relativizePath(result.fileName, projectRoot);
          return (
            <button
              key={`${result.fileName}:${result.line ?? 0}:${result.column ?? 0}:${result.preview ?? ""}`}
              type="button"
              onClick={() => {
                const editor = resolvePreferredEditor(availableEditors);
                void openInEditor({
                  editor,
                  cwd: result.fileName,
                  ...(result.line !== undefined
                    ? {
                        position: {
                          line: result.line,
                          ...(result.column === undefined ? {} : { column: result.column }),
                        },
                      }
                    : {}),
                  ...(projectRoot ? { projectRoot } : {}),
                }).catch(() => undefined);
              }}
              className="flex w-full cursor-pointer items-baseline gap-2 rounded-[var(--radius-chip)] px-1.5 py-0.5 text-left hover:bg-[var(--surface-hover)]"
            >
              <SplitFilePath
                path={relPath}
                suffix={result.line !== undefined ? `:${result.line}` : undefined}
                className="shrink-0 text-2xs"
              />
              {result.preview ? (
                <span className="min-w-0 truncate text-[var(--ink-muted)]">
                  {renderHighlightedPreview(result.preview, item.pattern)}
                </span>
              ) : null}
            </button>
          );
        })
      )}
      {results.length > 40 ? (
        <p className="tabular-nums border-t border-[var(--hairline-subtle)] px-1.5 pt-1.5 text-2xs text-[var(--ink-muted)]">
          Showing 40 of {results.length} matches
        </p>
      ) : null}
    </div>
  );
}

function WebSearchExpanded({ item }: { readonly item: WireOrchestrationV2WebSearchTurnItem }) {
  const openExternal = useCockpitStore((state) => state.openExternal);
  const results = item.results ?? [];

  return (
    <div className={`${EXPANDED_PANEL_CLASS} max-h-72 space-y-1.5 overflow-y-auto text-xs`}>
      {results.length === 0 ? (
        <p className="px-1 py-0.5 text-2xs text-[var(--ink-muted)]">No web results.</p>
      ) : (
        results.map((result) => {
          const host = formatHostname(result.url);
          return (
            <div
              key={`${result.url ?? ""}:${result.title ?? ""}`}
              className="rounded-[var(--radius-control)] bg-[var(--surface-canvas)] p-2"
            >
              <div className="flex items-baseline justify-between gap-2">
                {result.url ? (
                  <button
                    type="button"
                    onClick={() => void openExternal(result.url!).catch(() => undefined)}
                    className="inline-flex min-w-0 cursor-pointer items-center gap-1 font-medium text-[var(--ink-primary)] hover:underline"
                  >
                    <span className="truncate">{result.title || result.url}</span>
                    <ExternalLink className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                  </button>
                ) : (
                  <p className="truncate font-medium text-[var(--ink-primary)]">{result.title}</p>
                )}
                {host ? (
                  <span className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                    {host}
                  </span>
                ) : null}
              </div>
              {result.snippet ? (
                <p className="mt-0.5 text-2xs text-[var(--ink-secondary)]">{result.snippet}</p>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}

function TodoListExpanded({
  item,
  onJumpToPlan,
}: {
  readonly item: WireOrchestrationV2TodoListTurnItem;
  readonly onJumpToPlan?: (() => void) | undefined;
}) {
  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-1.5 text-xs`}>
      <ul className="space-y-1">
        {item.steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2">
            <TodoStepIcon status={step.status} />
            <span
              className={
                step.status === "completed"
                  ? "text-[var(--ink-muted)] line-through"
                  : step.status === "running"
                    ? "font-medium text-[var(--ink-primary)]"
                    : step.status === "failed"
                      ? "text-[var(--status-failed)]"
                      : step.status === "skipped"
                        ? "text-[var(--ink-muted)]"
                        : "text-[var(--ink-secondary)]"
              }
            >
              {step.text}
            </span>
          </li>
        ))}
      </ul>
      {onJumpToPlan ? (
        <div className="border-t border-[var(--hairline-subtle)] pt-1.5">
          <button
            type="button"
            onClick={onJumpToPlan}
            className="cursor-pointer text-2xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            Open live task list
          </button>
        </div>
      ) : null}
    </div>
  );
}

export type CommandRowExpandedProps =
  | {
      readonly kind: "command_execution";
      readonly threadId: string;
      readonly item: WireOrchestrationV2CommandExecutionTurnItem;
    }
  | {
      readonly kind: "dynamic_tool";
      readonly threadId: string;
      readonly item: WireOrchestrationV2DynamicToolTurnItem;
      readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
    }
  | {
      readonly kind: "subagent";
      readonly threadId: string;
      readonly item: WireOrchestrationV2SubagentTurnItem;
      readonly projectRoot?: string | null | undefined;
      readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
    }
  | {
      readonly kind: "file_change";
      readonly item: WireOrchestrationV2FileChangeTurnItem;
      readonly projectRoot?: string | null | undefined;
    }
  | {
      readonly kind: "file_search";
      readonly item: WireOrchestrationV2FileSearchTurnItem;
      readonly projectRoot?: string | null | undefined;
    }
  | {
      readonly kind: "web_search";
      readonly item: WireOrchestrationV2WebSearchTurnItem;
    }
  | {
      readonly kind: "todo_list";
      readonly item: WireOrchestrationV2TodoListTurnItem;
      readonly onJumpToPlan?: (() => void) | undefined;
    };

export function CommandRowExpanded(props: CommandRowExpandedProps) {
  switch (props.kind) {
    case "command_execution":
      return <CommandExecutionExpanded threadId={props.threadId} item={props.item} />;
    case "dynamic_tool":
      return (
        <DynamicToolExpanded
          threadId={props.threadId}
          item={props.item}
          onOpenImage={props.onOpenImage}
        />
      );
    case "subagent":
      return (
        <SubagentExpanded
          threadId={props.threadId}
          item={props.item}
          projectRoot={props.projectRoot}
          onOpenImage={props.onOpenImage}
        />
      );
    case "file_change":
      return <FileChangeExpanded item={props.item} projectRoot={props.projectRoot} />;
    case "file_search":
      return <FileSearchExpanded item={props.item} projectRoot={props.projectRoot} />;
    case "web_search":
      return <WebSearchExpanded item={props.item} />;
    case "todo_list":
      return <TodoListExpanded item={props.item} onJumpToPlan={props.onJumpToPlan} />;
  }
}

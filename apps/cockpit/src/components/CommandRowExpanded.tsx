import type {
  WireOrchestrationV2CommandExecutionTurnItem,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2FileChangeTurnItem,
  WireOrchestrationV2FileSearchTurnItem,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2TodoListTurnItem,
  WireOrchestrationV2WebSearchTurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Copy, ExternalLink, RefreshCw, WrapText } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useCopyFeedback } from "./useTimedFeedback.ts";
import { useT } from "../i18n/index.ts";

import {
  getCachedAnsiRenderer,
  hasAnsiEscape,
  loadAnsiRenderer,
  type AnsiRenderer,
} from "../markdown/highlightBridge.ts";
import { resolvePreferredEditor, type LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { commandOutputKey } from "../state/store/commandOutput.ts";
import { formatDurationMs } from "../state/elapsedTimer.ts";
import { useObservedMeasurement } from "../state/useElementSize.ts";
import {
  computeItemDurationMs,
  relativizePath,
  SplitFilePath,
  translateTurnItemStatus,
} from "./commandRowShared.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";

const UnifiedDiffView = retryableLazy(() =>
  import("./UnifiedDiffView.tsx").then((mod) => ({ default: mod.UnifiedDiffView })),
);

const EXPANDED_PANEL_CLASS =
  "hud-expanded-panel mt-1 ml-7 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2.5 shadow-[var(--edge-light)]";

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

type ImageLoadError =
  | { readonly kind: "failed" }
  | { readonly kind: "decode" }
  | { readonly kind: "raw"; readonly message: string };

function ViewedImagePreview({
  threadId,
  path,
  onOpenImage,
}: {
  readonly threadId: string;
  readonly path: string;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
}) {
  const t = useT("timeline");
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [url, setUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<ImageLoadError | null>(null);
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
          setLoadError(
            error instanceof Error ? { kind: "raw", message: error.message } : { kind: "failed" },
          );
        }
      });
  }, [mintAssetUrl, path, threadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mints signed media asset URL when expanded image preview mounts
  useEffect(() => {
    fetchImageUrl();
    return () => {
      tokenRef.current += 1;
    };
  }, [fetchImageUrl]);

  if (loadError !== null) {
    const errorDetail =
      loadError.kind === "failed"
        ? t("Failed to load image")
        : loadError.kind === "decode"
          ? t("Image failed to decode")
          : loadError.message;
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/30 bg-[var(--status-failed-surface)]/40 px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
      >
        <span className="truncate">
          {t("Could not load {fileName}: {error}", { fileName, error: errorDetail })}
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
          {t("Retry")}
        </button>
      </div>
    );
  }

  if (url === null) {
    return (
      <p className="font-mono text-2xs text-[var(--ink-muted)]">
        {t("Loading image {fileName}...", { fileName })}
      </p>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenImage([{ src: url, name: fileName, sourcePath: path }], 0)}
      className="block cursor-pointer overflow-hidden rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-transparent hover:border-[var(--hairline-strong)]"
    >
      <img
        src={url}
        alt={fileName}
        onError={() => {
          setUrl(null);
          setLoadError({ kind: "decode" });
        }}
        className="max-h-60 max-w-full object-contain"
      />
    </button>
  );
}

// Matches the line-clamp-4 class below.
const COMMAND_CLAMP_LINES = 4;

function ClampedCommand({ command }: { readonly command: string }) {
  const t = useT("timeline");
  const id = useId();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [showAll, setShowAll] = useState(false);
  const code = command.trimEnd();
  const overLineLimit = code.split("\n").length > COMMAND_CLAMP_LINES;
  // Long lines wrap, so a short command can still overflow the clamp.
  const clipped = useObservedMeasurement({
    enabled: !showAll && !overLineLimit,
    resetKey: code,
    initialValue: false,
    measure: () => {
      const box = boxRef.current;
      return box ? box.scrollHeight > box.clientHeight + 1 : undefined;
    },
    equals: Object.is,
    targets: () => [boxRef.current],
  });
  return (
    <div className="min-w-0 flex-1 font-mono text-xs text-[var(--ink-primary)]">
      <div
        id={id}
        ref={boxRef}
        data-command-text=""
        className={`whitespace-pre-wrap wrap-anywhere ${showAll ? "" : "line-clamp-4"}`}
      >
        <span className="select-none text-[var(--ink-muted)]">$ </span>
        <span>{code}</span>
      </div>
      {overLineLimit || clipped ? (
        <button
          type="button"
          aria-expanded={showAll}
          aria-controls={id}
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-0.5 cursor-pointer rounded-[var(--radius-control)] text-2xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
        >
          {showAll ? t("Show less") : t("Show all")}
        </button>
      ) : null}
    </div>
  );
}

function CommandExecutionExpanded({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2CommandExecutionTurnItem;
}) {
  const t = useT("timeline");
  const subscribeCommandOutput = useCockpitStore((state) => state.subscribeCommandOutput);
  const unsubscribeCommandOutput = useCockpitStore((state) => state.unsubscribeCommandOutput);
  const liveOutput = useCockpitStore(
    (state) => state.commandOutputsByItemId[commandOutputKey(threadId, item.id)] ?? null,
  );

  const [wrapped, setWrapped] = useState(false);
  const [ansiRenderer, setAnsiRenderer] = useState<AnsiRenderer | null>(() =>
    getCachedAnsiRenderer(),
  );
  const cmdCopy = useCopyFeedback();
  const outCopy = useCopyFeedback();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const followTailRef = useRef(true);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes to live command output stream only while row is expanded
  useEffect(() => {
    subscribeCommandOutput(threadId, item.id);
    return () => {
      unsubscribeCommandOutput(threadId, item.id);
    };
  }, [item.id, subscribeCommandOutput, threadId, unsubscribeCommandOutput]);

  const text = liveOutput?.text ?? item.output ?? "";
  const isTruncated = liveOutput?.truncated ?? false;
  const droppedLines = liveOutput?.droppedLines;
  const isRunning =
    item.status === "running" || item.status === "pending" || Boolean(liveOutput?.running);
  const isLoadingOmitted = text.length === 0 && Boolean(item.outputOmitted) && liveOutput === null;
  const containsAnsi = text.length > 0 && hasAnsiEscape(text);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- lazily loads WASM ANSI renderer only when command output contains ANSI escapes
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- pins terminal output tail to bottom before paint while command is actively streaming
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
      <div className="flex items-start justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-1.5">
        <ClampedCommand key={item.id} command={item.input} />
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => cmdCopy.copy(item.input)}
            aria-label={t("Copy command")}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {cmdCopy.copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {cmdCopy.copied ? t("Copied") : t("Copy cmd")}
          </button>
          <button
            type="button"
            onClick={() => setWrapped((prev) => !prev)}
            aria-pressed={wrapped}
            aria-label={t("Toggle output wrap")}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] ${
              wrapped
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <WrapText className="h-3 w-3" />
            {t("Wrap")}
          </button>
          {text.length > 0 ? (
            <button
              type="button"
              onClick={() => outCopy.copy(text)}
              aria-label={t("Copy command output")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {outCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {outCopy.copied ? t("Copied") : t("Copy output")}
            </button>
          ) : null}
        </div>
      </div>

      {isTruncated ? (
        <div className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-3 py-1 font-mono text-2xs text-[var(--ink-muted)]">
          {droppedLines !== undefined && droppedLines > 0
            ? t("Earlier {count} lines truncated · showing live tail", { count: droppedLines })
            : t("Earlier output truncated · showing live tail")}
        </div>
      ) : null}

      <div
        ref={bodyRef}
        onScroll={handleBodyScroll}
        className={`max-h-[360px] ${
          wrapped ? "overflow-x-hidden overflow-y-auto" : "overflow-auto"
        } px-3 py-2 font-mono text-xs leading-[18px] text-[var(--ink-secondary)]`}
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
              ? t("Loading output...")
              : isRunning
                ? t("Waiting for output...")
                : t("No output.")}
          </p>
        )}
      </div>

      {!isRunning || item.exitCode !== undefined || durationMs !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] px-3 py-1 font-mono text-2xs text-[var(--ink-muted)]">
          <span className="flex items-center gap-1.5">
            {isStopped ? (
              <span className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]">
                {t("stopped")}
              </span>
            ) : item.exitCode !== undefined ? (
              <span className={failed ? "text-[var(--status-failed)]" : "text-[var(--ink-muted)]"}>
                {t("exit {code}", { code: item.exitCode })}
              </span>
            ) : failed ? (
              <span className="text-[var(--status-failed)]">{t("failed")}</span>
            ) : (
              <span>{translateTurnItemStatus(item.status, t)}</span>
            )}
            {durationMs !== null && durationMs >= 1_000 ? (
              <span className="tabular-nums">· {formatDurationMs(durationMs, "detailed", t)}</span>
            ) : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}

type ToolHydrateError =
  | { readonly kind: "failed" }
  | { readonly kind: "raw"; readonly message: string };

function toHydrateError(error: unknown): ToolHydrateError {
  return error instanceof Error ? { kind: "raw", message: error.message } : { kind: "failed" };
}

function HydrateErrorNotice({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  const t = useT("timeline");
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--status-failed-surface)]/40 px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
    >
      <span className="truncate">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs text-[var(--ink-primary)]"
      >
        <RefreshCw className="h-3 w-3" />
        {t("Retry")}
      </button>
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
  const t = useT("timeline");
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const [hydrateError, setHydrateError] = useState<ToolHydrateError | null>(null);
  const [hydratedOnce, setHydratedOnce] = useState(false);
  const tokenRef = useRef(0);
  const inputCopy = useCopyFeedback();
  const outputCopy = useCopyFeedback();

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
          setHydrateError(toHydrateError(error));
          setHydratedOnce(true);
        }
      });
  }, [getTurnItem, item.id, threadId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates omitted tool output on demand when expanded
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
        <div
          className={
            item.viewedImagePath ? "border-t border-[var(--hairline-subtle)] pt-2" : undefined
          }
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
              {t("Input")}
            </p>
            <button
              type="button"
              onClick={() => inputCopy.copy(formattedInput)}
              aria-label={t("Copy tool input")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {inputCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {inputCopy.copied ? t("Copied") : t("Copy")}
            </button>
          </div>
          <pre className="max-h-48 overflow-auto bg-transparent px-1 py-1 font-mono text-2xs text-[var(--ink-secondary)]">
            {formattedInput}
          </pre>
        </div>
      ) : null}
      {hydrating && !formattedOutput ? (
        <p className="font-mono text-2xs text-[var(--ink-muted)]">{t("Loading tool output...")}</p>
      ) : hydrateError !== null && !formattedOutput ? (
        <HydrateErrorNotice
          message={
            hydrateError.kind === "failed" ? t("Failed to load tool output") : hydrateError.message
          }
          onRetry={() => {
            setHydrateError(null);
            setHydratedOnce(false);
            requestHydration();
          }}
        />
      ) : formattedOutput ? (
        <div
          className={
            formattedInput || item.viewedImagePath
              ? "border-t border-[var(--hairline-subtle)] pt-2"
              : undefined
          }
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
              {t("Output")}
            </p>
            <button
              type="button"
              onClick={() => outputCopy.copy(formattedOutput)}
              aria-label={t("Copy tool output")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {outputCopy.copied ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {outputCopy.copied ? t("Copied") : t("Copy")}
            </button>
          </div>
          <pre className="max-h-56 overflow-auto bg-transparent px-1 py-1 font-mono text-2xs text-[var(--ink-secondary)]">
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
  const t = useT("timeline");
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  const needsBodies = item.promptOmitted || item.resultOmitted || item.resultTruncated;
  const missingRevision = needsBodies ? item.updatedAt : null;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates omitted or cut subagent bodies on demand when expanded, again after each update
  useEffect(() => {
    if (missingRevision === null) return;
    void getTurnItem(threadId, item.id).catch(() => undefined);
  }, [getTurnItem, item.id, missingRevision, threadId]);

  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-2 text-xs`}>
      {item.progress ? (
        <p className="font-mono text-2xs text-[var(--ink-secondary)]">{item.progress}</p>
      ) : null}
      {item.prompt ? (
        <div
          className={item.progress ? "border-t border-[var(--hairline-subtle)] pt-2" : undefined}
        >
          <p className="mb-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
            {t("Brief")}
          </p>
          <div className="bg-transparent text-xs text-[var(--ink-secondary)]">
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
        <div
          className={
            item.progress || item.prompt
              ? "border-t border-[var(--hairline-subtle)] pt-2"
              : undefined
          }
        >
          <p className="mb-1 text-2xs font-medium tracking-wider text-[var(--ink-muted)] uppercase">
            {item.resultTruncated ? t("Result (truncated)") : t("Result")}
          </p>
          <div className="bg-transparent text-xs text-[var(--ink-primary)]">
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

type FileDiffPayload = Pick<WireOrchestrationV2FileChangeTurnItem, "diffStr" | "oldStr" | "newStr">;

function hasDiffPayload(payload: FileDiffPayload | null): payload is FileDiffPayload {
  return Boolean(payload?.diffStr || payload?.oldStr || payload?.newStr);
}

interface FileDiffFetch {
  readonly threadId: string;
  readonly id: string;
  readonly updatedAt: string;
  readonly payload: FileDiffPayload | null;
  readonly error: ToolHydrateError | null;
}

/** The wire projection omits the bodies of file changes, so an expanded row fetches its own. */
function useFileDiff(item: WireOrchestrationV2FileChangeTurnItem) {
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const [held, setFetched] = useState<FileDiffFetch | null>(null);
  const tokenRef = useRef(0);
  const { id, threadId, updatedAt } = item;
  // A row can be handed another item, whose diff is not the one held here.
  const fetched = held?.threadId === threadId && held.id === id ? held : null;
  const omitted = !hasDiffPayload(item);

  const request = useCallback(() => {
    const token = ++tokenRef.current;
    const settle = (payload: FileDiffPayload | null, error: ToolHydrateError | null) => {
      if (tokenRef.current === token) setFetched({ threadId, id, updatedAt, payload, error });
    };
    void getTurnItem(threadId, id).then(
      (result) => settle(result.item?.type === "file_change" ? result.item : null, null),
      (error: unknown) => settle(null, toHydrateError(error)),
    );
  }, [getTurnItem, id, threadId, updatedAt]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches the omitted diff on demand when expanded, and again when the change is revised
  useEffect(() => {
    if (!omitted) return;
    request();
    return () => {
      tokenRef.current += 1;
    };
  }, [omitted, request]);

  // A superseded diff stays up until its replacement settles, so a running edit does not flicker.
  const payload = omitted ? (fetched?.payload ?? null) : item;
  return {
    payload: hasDiffPayload(payload) ? payload : null,
    loading: omitted && fetched?.updatedAt !== updatedAt,
    error: omitted ? (fetched?.error ?? null) : null,
    retry: () => {
      setFetched(null);
      request();
    },
  };
}

function FileChangeExpanded({
  item,
  projectRoot,
}: {
  readonly item: WireOrchestrationV2FileChangeTurnItem;
  readonly projectRoot?: string | null | undefined;
}) {
  const t = useT("timeline");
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

  const diff = useFileDiff(item);
  const diffLoading = (
    <div className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-2 font-mono text-2xs text-[var(--ink-muted)]">
      {t("Loading diff...")}
    </div>
  );

  return (
    <div className="mt-1 ml-7 space-y-2 text-xs">
      {diff.payload === null || extraChanges.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-2.5 py-2">
          {diff.payload === null ? (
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
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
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

      {diff.payload !== null ? (
        <PanelErrorBoundary panelName={t("Diff View")} inline={true}>
          <Suspense fallback={diffLoading}>
            <UnifiedDiffView
              diffStr={diff.payload.diffStr}
              oldStr={diff.payload.oldStr}
              newStr={diff.payload.newStr}
              fileName={relMainPath}
              onOpenFile={() => openPath(item.fileName)}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : diff.loading ? (
        diffLoading
      ) : diff.error !== null ? (
        <HydrateErrorNotice
          message={diff.error.kind === "failed" ? t("Failed to load diff") : diff.error.message}
          onRetry={diff.retry}
        />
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
  const t = useT("timeline");
  const openInEditor = useCockpitStore((state) => state.openInEditor);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const results = item.results ?? [];
  const visibleResults = results.slice(0, 40);

  return (
    <div
      className={`${EXPANDED_PANEL_CLASS} max-h-72 space-y-0.5 overflow-x-hidden overflow-y-auto font-mono text-2xs`}
    >
      {visibleResults.length === 0 ? (
        <p className="px-1.5 py-1 text-[var(--ink-muted)]">{t("No matches found.")}</p>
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
          {t("Showing 40 of {count} matches", { count: results.length })}
        </p>
      ) : null}
    </div>
  );
}

function WebSearchExpanded({ item }: { readonly item: WireOrchestrationV2WebSearchTurnItem }) {
  const t = useT("timeline");
  const openExternal = useCockpitStore((state) => state.openExternal);
  const results = item.results ?? [];

  return (
    <div
      className={`${EXPANDED_PANEL_CLASS} max-h-72 divide-y divide-[var(--hairline-subtle)] overflow-x-hidden overflow-y-auto text-xs`}
    >
      {results.length === 0 ? (
        <p className="px-1 py-0.5 text-2xs text-[var(--ink-muted)]">{t("No web results.")}</p>
      ) : (
        results.map((result) => {
          const host = formatHostname(result.url);
          return (
            <div
              key={`${result.url ?? ""}:${result.title ?? ""}`}
              className="bg-transparent py-2 first:pt-0 last:pb-0"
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
  const t = useT("timeline");
  return (
    <div className={`${EXPANDED_PANEL_CLASS} space-y-1.5 text-xs`}>
      <ul className="space-y-1">
        {item.steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2">
            <PlanStepIcon status={step.status} className="mt-0.5" />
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
            {t("Open live task list")}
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

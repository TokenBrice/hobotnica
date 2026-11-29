import { ChevronDown, ChevronUp, Code2, ExternalLink, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  clampHtmlFrameHeight,
  type ForwardedShortcutEvent,
  type HtmlRenderMetadata,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildCockpitHtmlRenderShortcutsMessage,
  parseHtmlRenderBridgeMessage,
} from "../state/htmlRenderBridge.ts";

export const COCKPIT_HTML_RENDER_THEME = {
  appearance: "dark" as const,
  variables: {
    "--background": "#0a0b0c",
    "--foreground": "#eaebed",
    "--muted": "#111214",
    "--muted-foreground": "#a8a9ac",
    "--card": "#111214",
    "--card-foreground": "#eaebed",
    "--popover": "#18191b",
    "--popover-foreground": "#eaebed",
    "--secondary": "#1f2022",
    "--secondary-foreground": "#eaebed",
    "--border": "#252629",
    "--input": "#2c2d31",
    "--ring": "#a28ee8",
    "--primary": "#eaebed",
    "--primary-foreground": "#0a0b0c",
    "--accent": "#a28ee8",
    "--accent-foreground": "#0a0b0c",
    "--accent-surface": "#1d192b",
    "--accent-surface-foreground": "#a28ee8",
    "--destructive": "#ed7473",
    "--destructive-foreground": "#ffffff",
    "--destructive-surface": "#291819",
    "--destructive-surface-foreground": "#ed7473",
    "--warning": "#ebb353",
    "--warning-foreground": "#1a1100",
    "--warning-surface": "#292114",
    "--warning-surface-foreground": "#ebb353",
    "--success": "#4cc98f",
    "--success-foreground": "#04140e",
    "--info": "#6db0f4",
    "--info-foreground": "#6db0f4",
    "--code-background": "#111214",
    "--code-foreground": "#eaebed",
    "--chart-1": "#a28ee8",
    "--chart-2": "#4cc98f",
    "--chart-3": "#6db0f4",
    "--chart-4": "#ebb353",
    "--chart-5": "#e0835a",
    "--chart-6": "#ed7473",
    "--radius": "0.5rem",
    "--font-sans":
      '"Hobotnica Sans", "Inter Variable", "Inter", "Adwaita Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
    "--font-mono":
      '"Hobotnica Mono", "JetBrains Mono", "SF Mono", "SFMono-Regular", Menlo, Consolas, ui-monospace, monospace',
  },
} as const;

export function buildCockpitHtmlRenderThemeFragment(): string {
  const theme = encodeURIComponent(JSON.stringify(COCKPIT_HTML_RENDER_THEME));
  // Published attachments keep the bootstrap they were created with.
  return `#hobotnica-theme=${theme}&hobotnica-contain-scroll&t3-theme=${theme}&t3-contain-scroll`;
}

const MAX_ASSET_FILE_NAME_LENGTH = 255;
const HTML_EXTENSION = ".html";
const IFRAME_SHORTCUT_THROTTLE_MS = 150;
const TALL_RENDER_THRESHOLD_PX = 320;

function buildSafeHtmlFileName(title: string): string {
  const sanitized =
    title
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim() || "render";
  const maxBaseLength = MAX_ASSET_FILE_NAME_LENGTH - HTML_EXTENSION.length;
  const clampedBase = sanitized.slice(0, maxBaseLength).trim() || "render";
  return `${clampedBase}${HTML_EXTENSION}`;
}

export interface HtmlRenderFrameProps {
  readonly meta: HtmlRenderMetadata;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  readonly onInspectToolCall?: (() => void) | undefined;
  readonly inspectToolCallOpen?: boolean | undefined;
}

export function HtmlRenderFrame({
  meta,
  onOpenImage,
  onForwardedShortcut,
  onInspectToolCall,
  inspectToolCallOpen,
}: HtmlRenderFrameProps) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const openExternal = useCockpitStore((state) => state.openExternal);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const mintTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const lastShortcutAtRef = useRef(Number.NEGATIVE_INFINITY);

  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState(() => clampHtmlFrameHeight(meta.height));
  const [collapsed, setCollapsed] = useState(false);
  const [pendingExternalLink, setPendingExternalLink] = useState<{
    readonly attachmentId: string;
    readonly url: string;
  } | null>(null);

  const pendingExternalUrl =
    pendingExternalLink?.attachmentId === meta.attachmentId ? pendingExternalLink.url : null;
  const showCollapseToggle = frameHeight > TALL_RENDER_THRESHOLD_PX || collapsed;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifetime so manual reload promises ignore updates after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mintTokenRef.current += 1;
    };
  }, []);

  const mintFrameUrl = useCallback(
    (attachmentId: string, title: string) => {
      const token = ++mintTokenRef.current;
      void mintAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId,
          fileName: buildSafeHtmlFileName(title),
          mimeType: "text/html",
          disposition: "inline",
          renderIntent: "mcp-app",
        },
      })
        .then((result) => {
          if (!mountedRef.current || mintTokenRef.current !== token) return;
          setLoadError(null);
          setIframeSrc(`${result.relativeUrl}${buildCockpitHtmlRenderThemeFragment()}`);
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || mintTokenRef.current !== token) return;
          setLoadError(error instanceof Error ? error.message : String(error));
        });
    },
    [mintAssetUrl],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mints a short-lived signed asset URL for the sandboxed iframe
  useEffect(() => {
    mintFrameUrl(meta.attachmentId, meta.title);
    return () => {
      mintTokenRef.current += 1;
    };
  }, [meta.attachmentId, meta.title, mintFrameUrl]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- bridges postMessage events scoped strictly to this opaque-origin iframe
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;

      const parsed = parseHtmlRenderBridgeMessage(event.data);
      if (parsed === null) return;

      switch (parsed.kind) {
        case "size-changed":
          setFrameHeight(parsed.height);
          break;
        case "open-link": {
          // Always require an explicit parent-origin click so sandboxed HTML cannot self-trigger openExternal.
          setPendingExternalLink({ attachmentId: meta.attachmentId, url: parsed.url });
          if (parsed.rpcId !== undefined) {
            frameWindow.postMessage(
              {
                jsonrpc: "2.0",
                id: parsed.rpcId,
                error: { code: -32000, message: "User confirmation required" },
              },
              "*",
            );
          }
          break;
        }
        case "open-image":
          onOpenImage(parsed.images, parsed.index);
          break;
        case "keydown": {
          const now = Date.now();
          if (
            iframeRef.current !== null &&
            globalThis.document?.activeElement === iframeRef.current &&
            now - lastShortcutAtRef.current >= IFRAME_SHORTCUT_THROTTLE_MS
          ) {
            lastShortcutAtRef.current = now;
            onForwardedShortcut?.(parsed.shortcut);
          }
          break;
        }
      }
    };

    globalThis.window?.addEventListener("message", handleMessage);
    return () => {
      globalThis.window?.removeEventListener("message", handleMessage);
    };
  }, [meta.attachmentId, onForwardedShortcut, onOpenImage]);

  const handleIframeLoad = () => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    frameWindow.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: COCKPIT_HTML_RENDER_THEME.appearance,
          styles: { variables: COCKPIT_HTML_RENDER_THEME.variables },
        },
      },
      "*",
    );
    const shortcuts = buildCockpitHtmlRenderShortcutsMessage();
    frameWindow.postMessage({ ...shortcuts, method: "t3/notifications/shortcuts" }, "*");
    frameWindow.postMessage(shortcuts, "*");
  };

  const handleReload = () => {
    setLoadError(null);
    setPendingExternalLink(null);
    mintFrameUrl(meta.attachmentId, meta.title);
  };

  return (
    <div className="my-2 overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] shadow-[var(--edge-light)]">
      <div
        className={`flex items-center justify-between gap-2 bg-[var(--surface-panel)] px-3 py-1.5 text-[11px] text-[var(--ink-secondary)] ${
          collapsed ? "" : "border-b border-[var(--hairline-subtle)]"
        }`}
      >
        <span className="min-w-0 truncate font-medium text-[var(--ink-primary)]">{meta.title}</span>
        <div className="flex shrink-0 items-center gap-1">
          {showCollapseToggle ? (
            <button
              type="button"
              onClick={() => setCollapsed((prev) => !prev)}
              aria-expanded={!collapsed}
              aria-label={collapsed ? "Expand rendered HTML" : "Collapse rendered HTML"}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
            >
              {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
              {collapsed ? "Expand" : "Collapse"}
            </button>
          ) : null}
          {onInspectToolCall ? (
            <button
              type="button"
              onClick={onInspectToolCall}
              aria-pressed={Boolean(inspectToolCallOpen)}
              aria-label="Inspect tool call"
              className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
                inspectToolCallOpen
                  ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              Inspect
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleReload}
            aria-label="Reload rendered HTML"
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            Reload
          </button>
        </div>
      </div>

      {!collapsed && pendingExternalUrl !== null ? (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--status-needs-you)]/40 bg-[var(--surface-panel)] px-3 py-1.5 text-[11px]">
          <span className="min-w-0 truncate text-[var(--ink-secondary)]">
            Render wants to open{" "}
            <span className="font-mono text-[var(--ink-primary)]">{pendingExternalUrl}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const url = pendingExternalUrl;
                setPendingExternalLink(null);
                void openExternal(url).catch(() => undefined);
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              <ExternalLink className="h-3 w-3" />
              Open link
            </button>
            <button
              type="button"
              onClick={() => setPendingExternalLink(null)}
              aria-label="Dismiss link request"
              className="cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : null}

      {!collapsed && loadError !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-[var(--status-failed)]"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <button
            type="button"
            onClick={handleReload}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
          >
            <RefreshCw className="h-3 w-3" />
            Retry
          </button>
        </div>
      ) : iframeSrc === null ? (
        collapsed ? null : (
          <div
            className="flex items-center justify-center text-xs text-[var(--ink-muted)]"
            style={{ height: Math.min(frameHeight, 160) }}
          >
            Preparing sandboxed render...
          </div>
        )
      ) : (
        <iframe
          ref={iframeRef}
          src={iframeSrc}
          sandbox="allow-scripts allow-forms"
          onLoad={handleIframeLoad}
          aria-label={meta.title}
          className={collapsed ? "hidden" : "block w-full border-0 bg-[var(--surface-canvas)]"}
          style={{ height: frameHeight }}
        />
      )}
    </div>
  );
}

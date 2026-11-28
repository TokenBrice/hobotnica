import { ExternalLink, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  buildCockpitHtmlRenderShortcutsMessage,
  buildCockpitHtmlRenderThemeFragment,
  COCKPIT_HTML_RENDER_THEME,
  clampHtmlFrameHeight,
  parseHtmlRenderBridgeMessage,
  type ForwardedShortcutEvent,
  type HtmlRenderMetadata,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

const MAX_ASSET_FILE_NAME_LENGTH = 255;
const HTML_EXTENSION = ".html";
const IFRAME_SHORTCUT_THROTTLE_MS = 150;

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
}

export function HtmlRenderFrame({ meta, onOpenImage, onForwardedShortcut }: HtmlRenderFrameProps) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const openExternal = useCockpitStore((state) => state.openExternal);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const mintTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const lastShortcutAtRef = useRef(Number.NEGATIVE_INFINITY);

  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState(() => clampHtmlFrameHeight(meta.height));
  const [pendingExternalLink, setPendingExternalLink] = useState<{
    readonly attachmentId: string;
    readonly url: string;
  } | null>(null);

  const pendingExternalUrl =
    pendingExternalLink?.attachmentId === meta.attachmentId ? pendingExternalLink.url : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime so manual reload promises ignore updates after unmount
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a short-lived signed asset URL for the sandboxed iframe
  useEffect(() => {
    mintFrameUrl(meta.attachmentId, meta.title);
    return () => {
      mintTokenRef.current += 1;
    };
  }, [meta.attachmentId, meta.title, mintFrameUrl]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bridges postMessage events scoped strictly to this opaque-origin iframe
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
    frameWindow.postMessage(buildCockpitHtmlRenderShortcutsMessage(), "*");
  };

  return (
    <div className="my-2 overflow-hidden rounded-md border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)]">
      <div className="flex items-center justify-between border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1.5 text-[11px] text-[var(--ink-secondary)]">
        <span className="truncate font-medium text-[var(--ink-primary)]">{meta.title}</span>
        <button
          type="button"
          onClick={() => {
            setPendingExternalLink(null);
            mintFrameUrl(meta.attachmentId, meta.title);
          }}
          aria-label="Reload rendered HTML"
          className="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
        >
          <RefreshCw className="h-3 w-3" />
          Reload
        </button>
      </div>

      {pendingExternalUrl !== null ? (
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
              className="inline-flex cursor-pointer items-center gap-1 rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              <ExternalLink className="h-3 w-3" />
              Open link
            </button>
            <button
              type="button"
              onClick={() => setPendingExternalLink(null)}
              aria-label="Dismiss link request"
              className="cursor-pointer p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : null}

      {loadError !== null ? (
        <div className="px-3 py-3 text-xs text-[var(--status-failed)]">{loadError}</div>
      ) : iframeSrc === null ? (
        <div
          className="flex items-center justify-center text-xs text-[var(--ink-muted)]"
          style={{ height: Math.min(frameHeight, 160) }}
        >
          Preparing sandboxed render...
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          src={iframeSrc}
          sandbox="allow-scripts allow-forms"
          onLoad={handleIframeLoad}
          aria-label={meta.title}
          className="block w-full border-0 bg-[var(--surface-canvas)]"
          style={{ height: frameHeight }}
        />
      )}
    </div>
  );
}

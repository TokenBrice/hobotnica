import { useT } from "../i18n/index.ts";
import { ChevronDown, ChevronUp, Code2, ExternalLink, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useBoardFeedbackRouting } from "../state/boardFeedbackRouting.ts";
import {
  clampHtmlFrameHeight,
  type ForwardedShortcutEvent,
  type HtmlRenderMetadata,
  type LightboxImage,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  BOARD_READY_METHOD,
  BOARD_SELECTION_CHANGED_METHOD,
  MCP_APP_DOCUMENT_MESSAGE,
  boardSelectionKey,
  buildBoardSetSelectionMessage,
  buildCockpitHtmlRenderShortcutsMessage,
  formatBoardFeedbackMarkdown,
  parseHtmlRenderBridgeMessage,
  summarizeBoardSelection,
  type BoardSelectionItem,
} from "../state/htmlRenderBridge.ts";
import { mergeHtmlRenderThemeVariables } from "../state/themeSync.ts";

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

export function buildCockpitHtmlRenderThemeFragment(
  variables: Readonly<Record<string, string>> = COCKPIT_HTML_RENDER_THEME.variables,
): string {
  const theme = encodeURIComponent(
    JSON.stringify({
      appearance: COCKPIT_HTML_RENDER_THEME.appearance,
      variables,
    }),
  );
  // Published attachments keep the bootstrap they were created with.
  return `#hobotnica-theme=${theme}&hobotnica-contain-scroll&t3-theme=${theme}&t3-contain-scroll`;
}

const MAX_ASSET_FILE_NAME_LENGTH = 255;
const HTML_EXTENSION = ".html";
const IFRAME_SHORTCUT_THROTTLE_MS = 150;
const TALL_RENDER_THRESHOLD_PX = 320;
const BOARD_PING_TIMEOUT_MS = 1_500;
const SIZE_COALESCE_MS = 16;
const FRAME_INTERVAL_MS = 16;
const OPEN_IMAGE_MAX_PER_SECOND = 4;
const BOARD_SELECTION_MAX_PER_SECOND = 10;
export const BOARD_CLICKJACK_GUARD_MS = 500;
const MAX_STRIP_CHIPS = 12;
const EMPTY_BOARD_ITEMS: ReadonlyArray<BoardSelectionItem> = [];
const OPEN_IMAGE_METHODS: ReadonlySet<unknown> = new Set([
  "hobotnica/notifications/open-image",
  "t3/notifications/open-image",
]);

// Binds board messages to the document that handed us its port: the frame window outlives it.
interface DocumentBinding {
  readonly generation: number;
  port: MessagePort | null;
  alive: boolean;
  ready: boolean;
  readyPending: boolean;
  revoked: boolean;
  /** Loads of this generation's iframe; any second load means the frame navigated. */
  loads: number;
  /** Latest unparsed selection message, held until the rate gate or readiness allows it. */
  pendingSelection: unknown;
  selectionTimer: ReturnType<typeof setTimeout> | null;
  nextPing: number;
  syncedSignature: string;
  readonly pendingPings: Map<
    number,
    { readonly resolve: (alive: boolean) => void; readonly timer: ReturnType<typeof setTimeout> }
  >;
}

function createDocumentBinding(generation: number): DocumentBinding {
  return {
    generation,
    port: null,
    alive: false,
    ready: false,
    readyPending: false,
    revoked: false,
    loads: 0,
    pendingSelection: undefined,
    selectionTimer: null,
    nextPing: 0,
    syncedSignature: "",
    pendingPings: new Map(),
  };
}

function revokeDocumentBinding(binding: DocumentBinding): void {
  binding.revoked = true;
  binding.alive = false;
  binding.ready = false;
  binding.pendingSelection = undefined;
  if (binding.selectionTimer !== null) {
    clearTimeout(binding.selectionTimer);
    binding.selectionTimer = null;
  }
  if (binding.port !== null) {
    binding.port.onmessage = null;
    binding.port.close();
    binding.port = null;
  }
  for (const pending of binding.pendingPings.values()) {
    clearTimeout(pending.timer);
    pending.resolve(false);
  }
  binding.pendingPings.clear();
}

function pingDocumentBinding(binding: DocumentBinding): Promise<boolean> {
  const port = binding.port;
  if (port === null || binding.revoked) return Promise.resolve(false);
  const token = ++binding.nextPing;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      binding.pendingPings.delete(token);
      resolve(false);
    }, BOARD_PING_TIMEOUT_MS);
    binding.pendingPings.set(token, { resolve, timer });
    port.postMessage({ alive: token });
  });
}

function boardSignature(items: ReadonlyArray<BoardSelectionItem>): string {
  return JSON.stringify(items.map(({ id, state }) => [id, state]));
}

// `null` means the operator never edited this board, so the page keeps its own defaults.
function pushBoardSelection(
  binding: DocumentBinding,
  items: ReadonlyArray<BoardSelectionItem> | null,
  force: boolean,
): void {
  if (!binding.alive || binding.port === null || items === null) return;
  const signature = boardSignature(items);
  if (!force && signature === binding.syncedSignature) return;
  binding.syncedSignature = signature;
  const envelope = {
    message: buildBoardSetSelectionMessage(items),
    origin: globalThis.location?.origin ?? "",
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- MessagePort.postMessage takes no target origin
  binding.port.postMessage(envelope);
}

// Returns 0 and consumes a slot when allowed now, otherwise the ms until the next slot opens.
function createRateGate(maxPerSecond: number) {
  let lastAt = Number.NEGATIVE_INFINITY;
  let windowStart = Number.NEGATIVE_INFINITY;
  let count = 0;
  return () => {
    const now = Date.now();
    if (now - windowStart >= 1_000) {
      windowStart = now;
      count = 0;
    }
    const wait = Math.max(
      lastAt + FRAME_INTERVAL_MS - now,
      count >= maxPerSecond ? windowStart + 1_000 - now : 0,
    );
    if (wait > 0) return wait;
    count += 1;
    lastAt = now;
    return 0;
  };
}

function readStoredBoardItems(boardKey: string): ReadonlyArray<BoardSelectionItem> | null {
  return useCockpitStore.getState().boardSelectionsByKey[boardKey]?.items ?? null;
}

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

const LAZY_MOUNT_MARGIN = "1500px 0px";

export interface HtmlRenderFrameProps {
  readonly meta: HtmlRenderMetadata;
  readonly producingThreadId?: string | null | undefined;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  readonly onInspectToolCall?: (() => void) | undefined;
  readonly inspectToolCallOpen?: boolean | undefined;
}

export function HtmlRenderFrame(props: HtmlRenderFrameProps) {
  return <HtmlRenderFrameBody key={props.meta.attachmentId} {...props} />;
}

function HtmlRenderFrameBody({
  meta,
  producingThreadId,
  onOpenImage,
  onForwardedShortcut,
  onInspectToolCall,
  inspectToolCallOpen,
}: HtmlRenderFrameProps) {
  const t = useT("shell");
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const setBoardSelection = useCockpitStore((state) => state.setBoardSelection);
  const clearBoardOperatorNote = useCockpitStore((state) => state.clearBoardOperatorNote);
  const setBoardOperatorNote = useCockpitStore((state) => state.setBoardOperatorNote);
  const serverTheme = useCockpitStore((state) => state.serverTheme);
  const effectiveThemeVariables = useMemo(
    () => mergeHtmlRenderThemeVariables(COCKPIT_HTML_RENDER_THEME.variables, serverTheme),
    [serverTheme],
  );
  const boardKey = producingThreadId
    ? boardSelectionKey(producingThreadId, meta.attachmentId)
    : null;
  const boardEntry = useCockpitStore((state) =>
    boardKey === null ? undefined : state.boardSelectionsByKey[boardKey],
  );
  const operatorNote = useCockpitStore((state) =>
    boardKey === null ? "" : (state.boardOperatorNotesByKey[boardKey]?.note ?? ""),
  );
  const routing = useBoardFeedbackRouting(producingThreadId);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(() => typeof IntersectionObserver === "undefined");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const mintTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const lastShortcutAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastPostedThemeVariablesRef =
    useRef<Readonly<Record<string, string>>>(effectiveThemeVariables);
  const bindingRef = useRef<DocumentBinding>(createDocumentBinding(0));
  const sizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingHeightRef = useRef<number | null>(null);
  const sendAttemptRef = useRef(0);
  const scheduleSelectionRef = useRef<(binding: DocumentBinding) => void>(() => undefined);
  const [openImageGate] = useState(() => createRateGate(OPEN_IMAGE_MAX_PER_SECOND));
  const [selectionGate] = useState(() => createRateGate(BOARD_SELECTION_MAX_PER_SECOND));

  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [readyGeneration, setReadyGeneration] = useState<number | null>(null);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState(() => clampHtmlFrameHeight(meta.height));
  const [collapsed, setCollapsed] = useState(false);
  const [stripExpanded, setStripExpanded] = useState(() => operatorNote.length > 0);
  const [showAllItems, setShowAllItems] = useState(false);
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [guardExpiredAt, setGuardExpiredAt] = useState(0);
  const [pendingExternalLink, setPendingExternalLink] = useState<{
    readonly attachmentId: string;
    readonly url: string;
  } | null>(null);

  const pendingExternalUrl =
    pendingExternalLink?.attachmentId === meta.attachmentId ? pendingExternalLink.url : null;
  const showCollapseToggle = frameHeight > TALL_RENDER_THRESHOLD_PX || collapsed;
  const boardItems = boardEntry?.items ?? EMPTY_BOARD_ITEMS;
  const selectionChangedAt = boardEntry?.updatedAtMs ?? 0;
  const guardActive = selectionChangedAt > guardExpiredAt;
  const boardLive = readyGeneration === generation && !collapsed;
  const showStrip = boardLive && boardItems.length > 0;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks mount lifetime so manual reload promises ignore updates after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mintTokenRef.current += 1;
      revokeDocumentBinding(bindingRef.current);
      if (sizeTimerRef.current !== null) {
        clearTimeout(sizeTimerRef.current);
        sizeTimerRef.current = null;
      }
      pendingHeightRef.current = null;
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
          revokeDocumentBinding(bindingRef.current);
          if (sizeTimerRef.current !== null) {
            clearTimeout(sizeTimerRef.current);
            sizeTimerRef.current = null;
          }
          pendingHeightRef.current = null;
          bindingRef.current = createDocumentBinding(bindingRef.current.generation + 1);
          setGeneration(bindingRef.current.generation);
          setReadyGeneration(null);
          setNavigatedAway(false);
          setLoadError(null);
          const bootstrapVariables = mergeHtmlRenderThemeVariables(
            COCKPIT_HTML_RENDER_THEME.variables,
            useCockpitStore.getState().serverTheme,
          );
          setIframeSrc(
            `${result.relativeUrl}${buildCockpitHtmlRenderThemeFragment(bootstrapVariables)}`,
          );
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || mintTokenRef.current !== token) return;
          revokeDocumentBinding(bindingRef.current);
          setReadyGeneration(null);
          setNavigatedAway(false);
          setIframeSrc(null);
          setLoadError(error instanceof Error ? error.message : String(error));
        });
    },
    [mintAssetUrl],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mounts the iframe once the frame first comes near the viewport
  useEffect(() => {
    const el = rootRef.current;
    if (mounted || el === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setMounted(true);
      },
      // The margin only grows an explicit root: the page viewport is clipped by the scroller first.
      { root: el.closest(".timeline-scroller"), rootMargin: LAZY_MOUNT_MARGIN },
    );
    // A skipped content-visibility row has no inner layout, so watch the row itself.
    observer.observe(el.closest(".timeline-item") ?? el);
    return () => observer.disconnect();
  }, [mounted]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mints a short-lived signed asset URL for the sandboxed iframe
  useEffect(() => {
    if (!mounted) return;
    mintFrameUrl(meta.attachmentId, meta.title);
    return () => {
      mintTokenRef.current += 1;
    };
  }, [meta.attachmentId, meta.title, mintFrameUrl, mounted]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-enables feedback actions once the post-change clickjack guard elapses
  useEffect(() => {
    if (selectionChangedAt <= 0) return;
    const timer = setTimeout(
      () => setGuardExpiredAt(selectionChangedAt),
      Math.max(0, selectionChangedAt + BOARD_CLICKJACK_GUARD_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [selectionChangedAt]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors store selections (also edited from other frames) into this iframe's bound document
  useEffect(() => {
    if (bindingRef.current.ready) {
      pushBoardSelection(bindingRef.current, boardEntry?.items ?? null, false);
    }
  }, [boardEntry]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- re-posts updated host theme variables to live mounted iframes without reloading them
  useEffect(() => {
    if (lastPostedThemeVariablesRef.current === effectiveThemeVariables) return;
    lastPostedThemeVariablesRef.current = effectiveThemeVariables;
    if (bindingRef.current.revoked) return;
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    frameWindow.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: COCKPIT_HTML_RENDER_THEME.appearance,
          styles: { variables: effectiveThemeVariables },
        },
      },
      "*",
    );
  }, [effectiveThemeVariables]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- bridges postMessage events scoped strictly to this opaque-origin iframe
  useEffect(() => {
    const applyHeight = (height: number) => {
      if (sizeTimerRef.current !== null) {
        pendingHeightRef.current = height;
        return;
      }
      setFrameHeight(height);
      const flush = () => {
        const next = pendingHeightRef.current;
        pendingHeightRef.current = null;
        if (next === null) {
          sizeTimerRef.current = null;
          return;
        }
        setFrameHeight(next);
        sizeTimerRef.current = setTimeout(flush, SIZE_COALESCE_MS);
      };
      sizeTimerRef.current = setTimeout(flush, SIZE_COALESCE_MS);
    };

    const revokeLive = (binding: DocumentBinding) => {
      revokeDocumentBinding(binding);
      setReadyGeneration(null);
    };

    const applySelection = (binding: DocumentBinding, raw: unknown) => {
      const parsed = parseHtmlRenderBridgeMessage(raw);
      if (boardKey === null || parsed?.kind !== "board-selection-changed") return;
      binding.syncedSignature = boardSignature(parsed.items);
      setBoardSelection(boardKey, parsed.items);
    };

    // Trailing-edge coalescing: the latest snapshot always lands once the gate reopens.
    const scheduleSelection = (binding: DocumentBinding) => {
      if (binding.selectionTimer !== null || binding.revoked) return;
      const wait = selectionGate();
      if (wait > 0) {
        binding.selectionTimer = setTimeout(() => {
          binding.selectionTimer = null;
          scheduleSelectionRef.current(binding);
        }, wait);
        return;
      }
      const raw = binding.pendingSelection;
      binding.pendingSelection = undefined;
      if (raw === undefined) return;
      // Act only once the bound document confirms it is still the frame's live document.
      void pingDocumentBinding(binding).then((alive) => {
        if (bindingRef.current !== binding || binding.revoked) return;
        if (!alive) {
          revokeLive(binding);
          return;
        }
        applySelection(binding, raw);
      });
    };
    scheduleSelectionRef.current = scheduleSelection;

    const handleBoardReady = (binding: DocumentBinding) => {
      if (binding.ready || binding.readyPending) return;
      binding.readyPending = true;
      void pingDocumentBinding(binding).then((alive) => {
        binding.readyPending = false;
        if (bindingRef.current !== binding || binding.revoked || boardKey === null) return;
        if (!alive) {
          revokeLive(binding);
          return;
        }
        binding.alive = true;
        binding.ready = true;
        setReadyGeneration(binding.generation);
        const raw = binding.pendingSelection;
        if (raw === undefined) {
          pushBoardSelection(binding, readStoredBoardItems(boardKey), true);
          return;
        }
        binding.pendingSelection = undefined;
        applySelection(binding, raw);
      });
    };

    const handleMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;

      const binding = bindingRef.current;
      if (binding.revoked) {
        for (const transferred of event.ports ?? []) transferred.close();
        return;
      }

      const data = event.data as { readonly t3?: unknown; readonly method?: unknown } | null;
      if (typeof data !== "object" || data === null) return;
      if (data.t3 === MCP_APP_DOCUMENT_MESSAGE) {
        const port = event.ports?.[0];
        // First port wins for this host load; later documents in the same frame are ignored.
        if (!port || binding.port !== null) {
          for (const transferred of event.ports ?? []) transferred.close();
          return;
        }
        for (let i = 1; i < (event.ports?.length ?? 0); i += 1) event.ports[i]?.close();
        binding.port = port;
        port.onmessage = (portEvent: MessageEvent) => {
          const token = (portEvent.data as { readonly alive?: unknown } | null)?.alive;
          const pending = typeof token === "number" ? binding.pendingPings.get(token) : undefined;
          if (pending === undefined) return;
          clearTimeout(pending.timer);
          binding.pendingPings.delete(token as number);
          pending.resolve(true);
        };
        void pingDocumentBinding(binding).then((alive) => {
          if (bindingRef.current !== binding || binding.revoked) return;
          if (!alive) {
            revokeDocumentBinding(binding);
            return;
          }
          binding.alive = true;
          pushBoardSelection(binding, boardKey ? readStoredBoardItems(boardKey) : null, true);
        });
        return;
      }

      // Cheap method gates run before any deep parsing of page-supplied payloads.
      const method = data.method;
      if (method === BOARD_READY_METHOD || method === BOARD_SELECTION_CHANGED_METHOD) {
        const binding = bindingRef.current;
        if (boardKey === null || binding.port === null || binding.revoked) return;
        if (method === BOARD_READY_METHOD) {
          if (parseHtmlRenderBridgeMessage(data)?.kind === "board-ready") handleBoardReady(binding);
          return;
        }
        if (!binding.ready && !binding.readyPending) return;
        binding.pendingSelection = data;
        if (binding.ready) scheduleSelection(binding);
        return;
      }
      if (OPEN_IMAGE_METHODS.has(method) && openImageGate() > 0) return;

      const parsed = parseHtmlRenderBridgeMessage(event.data);
      if (parsed === null) return;

      switch (parsed.kind) {
        case "size-changed":
          applyHeight(parsed.height);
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
        case "board-ready":
        case "board-selection-changed":
          break;
      }
    };

    globalThis.window?.addEventListener("message", handleMessage);
    return () => {
      globalThis.window?.removeEventListener("message", handleMessage);
    };
  }, [
    boardKey,
    meta.attachmentId,
    onForwardedShortcut,
    onOpenImage,
    openImageGate,
    selectionGate,
    setBoardSelection,
  ]);

  const handleIframeLoad = (loadGeneration: number) => {
    const binding = bindingRef.current;
    if (binding.generation !== loadGeneration) return;
    binding.loads += 1;
    // A second load means the frame navigated away from the host-initiated document.
    if (binding.loads > 1 || binding.revoked) {
      if (!binding.revoked) {
        revokeDocumentBinding(binding);
        setReadyGeneration(null);
      }
      setNavigatedAway(true);
      setPendingExternalLink(null);
      return;
    }
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    const currentThemeVariables = mergeHtmlRenderThemeVariables(
      COCKPIT_HTML_RENDER_THEME.variables,
      useCockpitStore.getState().serverTheme,
    );
    lastPostedThemeVariablesRef.current = currentThemeVariables;
    frameWindow.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: COCKPIT_HTML_RENDER_THEME.appearance,
          styles: { variables: currentThemeVariables },
        },
      },
      "*",
    );
    const shortcuts = buildCockpitHtmlRenderShortcutsMessage();
    frameWindow.postMessage({ ...shortcuts, method: "t3/notifications/shortcuts" }, "*");
    frameWindow.postMessage(shortcuts, "*");
  };

  const handleReload = () => {
    if (!mounted) {
      setMounted(true);
      return;
    }
    setLoadError(null);
    setPendingExternalLink(null);
    mintFrameUrl(meta.attachmentId, meta.title);
  };

  const buildFeedback = (note: string) =>
    formatBoardFeedbackMarkdown({
      title: meta.title,
      attachmentId: meta.attachmentId,
      items: boardItems,
      operatorNote: note,
    });

  const handleInsertFeedback = () => {
    if (guardActive || !routing?.insert) return;
    routing.insert(buildFeedback(operatorNote));
    if (boardKey !== null) clearBoardOperatorNote(boardKey, operatorNote);
  };

  const handleSendFeedback = () => {
    const send = routing?.send;
    if (guardActive || !send || sendingFeedback) return;
    const submittedNote = operatorNote;
    const attempt = ++sendAttemptRef.current;
    setSendingFeedback(true);
    void send(buildFeedback(submittedNote))
      .then(() => {
        if (boardKey !== null) clearBoardOperatorNote(boardKey, submittedNote);
      })
      .catch((error: unknown) => {
        useCockpitStore
          .getState()
          .setLastError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (sendAttemptRef.current === attempt) setSendingFeedback(false);
      });
  };

  const summary = summarizeBoardSelection(boardItems);
  const guardTitle = guardActive
    ? t("Selection just changed; review it before sending")
    : undefined;

  return (
    <div
      ref={rootRef}
      className="my-2 overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] shadow-[var(--edge-light)]"
    >
      <div
        className={`flex items-center justify-between gap-2 bg-[var(--surface-panel)] px-3 py-1.5 text-[11px] text-[var(--ink-secondary)] ${
          collapsed ? "" : "border-b border-[var(--hairline-subtle)]"
        }`}
      >
        <span className="min-w-0 truncate font-medium text-[var(--ink-primary)]">{meta.title}</span>
        <div className="flex shrink-0 items-center gap-1">
          {navigatedAway ? (
            <button
              type="button"
              onClick={handleReload}
              data-navigated-away="true"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-chip)] border border-[var(--status-needs-you)]/40 bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--status-needs-you)] hover:border-[var(--status-needs-you)]"
            >
              <RefreshCw className="h-3 w-3" />
              {t("Navigated away · Reload")}
            </button>
          ) : null}
          {showCollapseToggle ? (
            <button
              type="button"
              onClick={() => setCollapsed((prev) => !prev)}
              aria-expanded={!collapsed}
              aria-label={t(collapsed ? "Expand rendered HTML" : "Collapse rendered HTML")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
            >
              {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
              {t(collapsed ? "Expand" : "Collapse")}
            </button>
          ) : null}
          {onInspectToolCall ? (
            <button
              type="button"
              onClick={onInspectToolCall}
              aria-pressed={Boolean(inspectToolCallOpen)}
              aria-label={t("Inspect tool call")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
                inspectToolCallOpen
                  ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              {t("Inspect")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleReload}
            aria-label={t("Reload rendered HTML")}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            {t("Reload")}
          </button>
        </div>
      </div>

      {!collapsed && pendingExternalUrl !== null ? (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--status-needs-you)]/40 bg-[var(--surface-panel)] px-3 py-1.5 text-[11px]">
          <span className="min-w-0 truncate text-[var(--ink-secondary)]">
            {t("Render wants to open")}{" "}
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
              {t("Open link")}
            </button>
            <button
              type="button"
              onClick={() => setPendingExternalLink(null)}
              aria-label={t("Dismiss link request")}
              className="cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : null}

      {showStrip ? (
        <div
          role="group"
          aria-label={t("Board selection")}
          className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1.5 text-[11px]"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setStripExpanded((prev) => !prev)}
              aria-expanded={stripExpanded}
              className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              {stripExpanded ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
              <span className="truncate">
                {t("Shortlisted: {picked} · Rejected: {rejected}", {
                  picked: summary.shortlisted.length,
                  rejected: summary.rejected.length,
                })}
                {summary.notes.length > 0
                  ? ` · ${t("Notes: {count}", { count: summary.notes.length })}`
                  : ""}
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleInsertFeedback}
                disabled={guardActive || !routing?.insert}
                title={routing?.insertDisabledReason ?? guardTitle}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("Insert into draft")}
              </button>
              {routing?.send ? (
                <button
                  type="button"
                  onClick={handleSendFeedback}
                  disabled={guardActive || sendingFeedback}
                  title={guardTitle}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("Send feedback")}
                </button>
              ) : null}
            </div>
          </div>
          {stripExpanded ? (
            <div className="mt-1.5 space-y-1.5">
              {showAllItems ? (
                <ul
                  aria-label={t("All items included in feedback")}
                  className="max-h-40 space-y-0.5 overflow-y-auto text-[var(--ink-secondary)]"
                >
                  {boardItems.map((item) => (
                    <li key={item.id} className="break-words">
                      {t(item.state)}: {item.label ?? item.id}
                      {item.note ? (
                        <span className="text-[var(--ink-muted)]"> ({item.note})</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="flex flex-wrap gap-1">
                  {boardItems.slice(0, MAX_STRIP_CHIPS).map((item) => (
                    <li
                      key={item.id}
                      title={item.note}
                      className="max-w-full truncate rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]"
                    >
                      {t(item.state)}: {item.label ?? item.id}
                    </li>
                  ))}
                </ul>
              )}
              {boardItems.length > MAX_STRIP_CHIPS || summary.notes.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setShowAllItems((prev) => !prev)}
                  aria-expanded={showAllItems}
                  className="cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  {showAllItems
                    ? t("Show fewer")
                    : t("Show all {count}", { count: boardItems.length })}
                </button>
              ) : null}
              <textarea
                rows={2}
                value={operatorNote}
                onChange={(event) => {
                  if (boardKey !== null) setBoardOperatorNote(boardKey, event.target.value);
                }}
                aria-label={t("Feedback note")}
                placeholder={t("Optional note for the agent")}
                className="block w-full resize-none overflow-x-hidden rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2 py-1 text-[11px] text-[var(--ink-primary)] focus:outline-none"
              />
            </div>
          ) : null}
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
            {t("Retry")}
          </button>
        </div>
      ) : iframeSrc === null ? (
        collapsed ? null : (
          <div
            className="flex items-center justify-center text-xs text-[var(--ink-muted)]"
            style={{ height: frameHeight }}
          >
            {t("Preparing sandboxed render...")}
          </div>
        )
      ) : (
        <iframe
          key={generation}
          ref={iframeRef}
          src={iframeSrc}
          sandbox="allow-scripts allow-forms"
          onLoad={() => handleIframeLoad(generation)}
          aria-label={meta.title}
          className={collapsed ? "hidden" : "block w-full border-0 bg-[var(--surface-canvas)]"}
          style={{ height: frameHeight }}
        />
      )}
    </div>
  );
}

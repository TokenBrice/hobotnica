import {
  clampHtmlFrameHeight,
  matchesLetterShortcut,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "./cockpitHelpers.ts";

export type HtmlRenderBridgeEvent =
  | { readonly kind: "open-link"; readonly url: string; readonly rpcId?: string | number }
  | {
      readonly kind: "open-image";
      readonly images: ReadonlyArray<LightboxImage>;
      readonly index: number;
    }
  | { readonly kind: "size-changed"; readonly height: number }
  | { readonly kind: "keydown"; readonly shortcut: ForwardedShortcutEvent };

function isSafeExternalHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeLightboxImageUrl(raw: string): boolean {
  const normalized = raw.trim();
  if (
    /^\/api\/assets\/[^\s<>"]+$/i.test(normalized) &&
    !normalized.includes("..") &&
    !/%2e/i.test(normalized)
  ) {
    return true;
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(normalized)) return true;
  return false;
}

export function isForwardedCockpitShortcut(ev: ForwardedShortcutEvent): boolean {
  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
    return (
      ev.code === "Digit1" ||
      ev.code === "Digit2" ||
      ev.code === "Digit3" ||
      ev.code === "Digit4" ||
      ev.code === "BracketRight" ||
      ev.key === "]" ||
      matchesLetterShortcut(ev, "c", "KeyC") ||
      matchesLetterShortcut(ev, "m", "KeyM") ||
      matchesLetterShortcut(ev, "p", "KeyP") ||
      matchesLetterShortcut(ev, "t", "KeyT") ||
      matchesLetterShortcut(ev, "u", "KeyU")
    );
  }
  if (
    (ev.ctrlKey || ev.metaKey) &&
    !ev.altKey &&
    !ev.shiftKey &&
    (matchesLetterShortcut(ev, "b", "KeyB") ||
      matchesLetterShortcut(ev, "k", "KeyK") ||
      matchesLetterShortcut(ev, ",", "Comma"))
  ) {
    return true;
  }
  return false;
}

export function parseHtmlRenderBridgeMessage(data: unknown): HtmlRenderBridgeEvent | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Readonly<Record<string, unknown>>;

  // JSON-RPC 2.0 protocol emitted by `injectHtmlRenderBootstrap` on the server.
  if (record.jsonrpc === "2.0" && typeof record.method === "string") {
    const params =
      typeof record.params === "object" && record.params !== null
        ? (record.params as Readonly<Record<string, unknown>>)
        : null;
    if (params === null) return null;

    if (record.method === "ui/open-link") {
      if (typeof params.url === "string" && isSafeExternalHttpUrl(params.url)) {
        const rpcId =
          typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
        return {
          kind: "open-link",
          url: params.url,
          ...(rpcId === undefined ? {} : { rpcId }),
        };
      }
      return null;
    }

    if (record.method === "ui/notifications/size-changed") {
      if (
        typeof params.height === "number" &&
        Number.isFinite(params.height) &&
        params.height > 0
      ) {
        return { kind: "size-changed", height: clampHtmlFrameHeight(params.height) };
      }
      return null;
    }

    if (
      record.method === "hobotnica/notifications/open-image" ||
      record.method === "t3/notifications/open-image"
    ) {
      const clickedSrc = typeof params.src === "string" ? params.src : "";
      if (!isSafeLightboxImageUrl(clickedSrc)) return null;
      const clickedName =
        typeof params.name === "string" && params.name.trim().length > 0
          ? params.name.trim()
          : "Image";
      const gallery: LightboxImage[] = [];
      let index = 0;
      if (Array.isArray(params.images)) {
        for (const [pos, entry] of params.images.entries()) {
          if (typeof entry !== "object" || entry === null) continue;
          const img = entry as Readonly<Record<string, unknown>>;
          if (typeof img.src !== "string" || !isSafeLightboxImageUrl(img.src)) continue;
          if (pos === params.index) index = gallery.length;
          gallery.push({
            src: img.src,
            name:
              typeof img.name === "string" && img.name.trim().length > 0
                ? img.name.trim()
                : "Image",
          });
        }
      }
      return gallery.length > 0
        ? { kind: "open-image", images: gallery, index }
        : { kind: "open-image", images: [{ src: clickedSrc, name: clickedName }], index: 0 };
    }

    if (
      record.method === "hobotnica/notifications/keydown" ||
      record.method === "t3/notifications/keydown"
    ) {
      if (typeof params.key === "string" && typeof params.code === "string") {
        const shortcut: ForwardedShortcutEvent = {
          key: params.key,
          code: params.code,
          altKey: params.altKey === true,
          ctrlKey: params.ctrlKey === true,
          metaKey: params.metaKey === true,
          shiftKey: params.shiftKey === true,
        };
        if (isForwardedCockpitShortcut(shortcut)) {
          return { kind: "keydown", shortcut };
        }
      }
      return null;
    }
    return null;
  }

  // Direct cockpit event fallback envelope (`{ type: "open-link" | "open-image" | "size-changed" | "keydown" }`).
  if (typeof record.type === "string") {
    if (
      record.type === "open-link" &&
      typeof record.url === "string" &&
      isSafeExternalHttpUrl(record.url)
    ) {
      return { kind: "open-link", url: record.url };
    }
    if (
      record.type === "size-changed" &&
      typeof record.height === "number" &&
      Number.isFinite(record.height) &&
      record.height > 0
    ) {
      return { kind: "size-changed", height: clampHtmlFrameHeight(record.height) };
    }
    if (
      record.type === "open-image" &&
      typeof record.src === "string" &&
      isSafeLightboxImageUrl(record.src)
    ) {
      const name =
        typeof record.name === "string" && record.name.trim().length > 0
          ? record.name.trim()
          : "Image";
      return { kind: "open-image", images: [{ src: record.src, name }], index: 0 };
    }
    if (
      record.type === "keydown" &&
      typeof record.key === "string" &&
      typeof record.code === "string"
    ) {
      const shortcut: ForwardedShortcutEvent = {
        key: record.key,
        code: record.code,
        altKey: record.altKey === true,
        ctrlKey: record.ctrlKey === true,
        metaKey: record.metaKey === true,
        shiftKey: record.shiftKey === true,
      };
      if (isForwardedCockpitShortcut(shortcut)) {
        return { kind: "keydown", shortcut };
      }
    }
  }

  return null;
}

export function buildCockpitHtmlRenderShortcutsMessage() {
  return {
    jsonrpc: "2.0" as const,
    method: "hobotnica/notifications/shortcuts" as const,
    params: {
      shortcuts: [
        { key: "1", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "2", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "3", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "4", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "]", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "c", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "m", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "p", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "t", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "u", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
        { key: "b", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: "b", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        { key: "k", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        { key: ",", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: ",", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
      ],
      blocked: [],
    },
  };
}

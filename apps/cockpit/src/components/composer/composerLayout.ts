import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import type { RefObject } from "react";

import type { VoiceLiveSpan } from "../../state/voiceBridge.ts";
import { useTopLayerPopover } from "../useTopLayerPopover.ts";

function supportsFieldSizingContent(): boolean {
  return (
    typeof globalThis.CSS !== "undefined" &&
    typeof globalThis.CSS.supports === "function" &&
    globalThis.CSS.supports("field-sizing", "content")
  );
}

const DEFAULT_TEXTAREA_MIN_HEIGHT = 48;
const DEFAULT_TEXTAREA_MAX_HEIGHT = 220;

interface ComposerHeightBudget {
  readonly maxTextareaHeight: number;
  readonly needsScrollFallback: boolean;
}

function computeComposerHeightBudget(input: {
  readonly availableComposerHeight: number | null;
  readonly composerChromeHeight: number;
  readonly minTextareaHeight: number;
}): ComposerHeightBudget {
  if (input.availableComposerHeight === null) {
    return { maxTextareaHeight: DEFAULT_TEXTAREA_MAX_HEIGHT, needsScrollFallback: false };
  }
  const remaining = Math.floor(input.availableComposerHeight - input.composerChromeHeight);
  if (remaining < input.minTextareaHeight) {
    return { maxTextareaHeight: input.minTextareaHeight, needsScrollFallback: true };
  }
  return {
    maxTextareaHeight: Math.min(DEFAULT_TEXTAREA_MAX_HEIGHT, remaining),
    needsScrollFallback: false,
  };
}

function elementBoxHeight(el: HTMLElement): number {
  const offset = el.offsetHeight;
  if (offset > 0) return offset;
  return el.getBoundingClientRect().height;
}

function resolveTextareaMinHeight(el: HTMLTextAreaElement): number {
  const computed = Number.parseFloat(globalThis.getComputedStyle(el).minHeight);
  return Number.isFinite(computed) && computed > 0 ? computed : DEFAULT_TEXTAREA_MIN_HEIGHT;
}

function measurePaneComposerBudget(
  pane: HTMLElement,
  shell: HTMLElement,
  inner: HTMLElement,
  card: HTMLElement,
  textarea: HTMLTextAreaElement,
  minTextareaHeight: number,
  chrome: Set<HTMLElement>,
): ComposerHeightBudget {
  let reservedSiblings = 0;
  for (const child of Array.from(pane.children)) {
    if (!(child instanceof HTMLElement) || child === shell) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    if (Number.parseFloat(style.flexGrow) > 0) {
      const minH = Number.parseFloat(style.minHeight);
      if (Number.isFinite(minH) && minH > 0) reservedSiblings += minH;
      continue;
    }
    chrome.add(child);
    reservedSiblings +=
      elementBoxHeight(child) +
      (Number.parseFloat(style.marginTop) || 0) +
      (Number.parseFloat(style.marginBottom) || 0);
  }

  const shellStyle = globalThis.getComputedStyle(shell);
  const shellPadY =
    (Number.parseFloat(shellStyle.paddingTop) || 0) +
    (Number.parseFloat(shellStyle.paddingBottom) || 0);
  let innerExtras = 0;
  for (const child of Array.from(inner.children)) {
    if (!(child instanceof HTMLElement) || child === card) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    chrome.add(child);
    innerExtras += elementBoxHeight(child);
  }
  const cardStyle = globalThis.getComputedStyle(card);
  const cardOverhead =
    (Number.parseFloat(cardStyle.borderTopWidth) || 0) +
    (Number.parseFloat(cardStyle.borderBottomWidth) || 0) +
    (Number.parseFloat(cardStyle.paddingTop) || 0) +
    (Number.parseFloat(cardStyle.paddingBottom) || 0);
  let cardExtras = 0;
  for (const child of Array.from(card.children)) {
    if (!(child instanceof HTMLElement) || child === textarea || child.contains(textarea)) continue;
    const style = globalThis.getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed" || style.display === "none") {
      continue;
    }
    chrome.add(child);
    cardExtras += elementBoxHeight(child);
  }

  return computeComposerHeightBudget({
    availableComposerHeight: Math.max(0, pane.clientHeight - reservedSiblings),
    composerChromeHeight: Math.ceil(shellPadY + innerExtras + cardOverhead + cardExtras),
    minTextareaHeight,
  });
}

function newlineCount(value: string) {
  let count = 0;
  for (let i = value.indexOf("\n"); i !== -1; i = value.indexOf("\n", i + 1)) count++;
  return count;
}

function measureFallbackTextareaHeight(
  el: HTMLTextAreaElement,
  previous: string,
  maxHeight: number,
  minHeight: number,
): void {
  const value = el.value;
  const current = Number.parseFloat(el.style.height) || minHeight;
  const appended = value.startsWith(previous);
  const growing =
    value.length > previous.length && (appended || newlineCount(value) >= newlineCount(previous));
  // A fixed height floors scrollHeight. Only remove that floor if content could have shrunk.
  let height = growing ? el.scrollHeight : 0;
  if (!growing || (!appended && height <= current && current > minHeight)) {
    el.style.height = "auto";
    height = el.scrollHeight;
  }
  const next = Math.min(maxHeight, Math.max(minHeight, height)) + "px";
  if (el.style.height !== next) el.style.height = next;
}

export function observeComposerLayout(
  shell: HTMLElement,
  inner: HTMLElement,
  card: HTMLElement,
  textarea: HTMLTextAreaElement,
) {
  const pane = shell.parentElement?.hasAttribute("data-chat-pane") ? shell.parentElement : null;
  const nativeSizing = supportsFieldSizingContent();
  let minHeight = DEFAULT_TEXTAREA_MIN_HEIGHT;
  let maxHeight = DEFAULT_TEXTAREA_MAX_HEIGHT;
  let previous: string | null = null;
  let chrome = new Set<HTMLElement>();
  let lastWidth = textarea.clientWidth;
  let resizeFrame: number | null = null;

  function syncText() {
    if (previous === textarea.value) return;
    if (textarea.value.length === 0) {
      if (textarea.style.height) textarea.style.height = "";
    } else if (!nativeSizing) {
      measureFallbackTextareaHeight(textarea, previous ?? textarea.value, maxHeight, minHeight);
    }
    previous = textarea.value;
  }

  function remeasure() {
    minHeight = resolveTextareaMinHeight(textarea);
    const nextChrome = new Set<HTMLElement>();
    const budget =
      pane && pane.clientHeight > 0
        ? measurePaneComposerBudget(pane, shell, inner, card, textarea, minHeight, nextChrome)
        : null;
    for (const el of chrome) if (!nextChrome.has(el)) resizeObserver?.unobserve(el);
    for (const el of nextChrome) if (!chrome.has(el)) resizeObserver?.observe(el);
    chrome = nextChrome;

    maxHeight = budget?.maxTextareaHeight ?? DEFAULT_TEXTAREA_MAX_HEIGHT;
    const property = "--hud-composer-input-max";
    const max = budget ? maxHeight + "px" : "";
    if (shell.style.getPropertyValue(property) !== max) {
      if (max) shell.style.setProperty(property, max);
      else shell.style.removeProperty(property);
    }
    const attr = "data-composer-scroll";
    if (budget?.needsScrollFallback) {
      if (shell.getAttribute(attr) !== "true") shell.setAttribute(attr, "true");
    } else if (shell.hasAttribute(attr)) {
      shell.removeAttribute(attr);
    }
    previous = null;
    syncText();
  }

  // Observe the rows reserving space, never the growing shell or flexible timeline.
  const resizeObserver =
    typeof globalThis.ResizeObserver === "function"
      ? new globalThis.ResizeObserver((entries) => {
          const width = textarea.clientWidth;
          if (width === lastWidth && entries.every(({ target }) => target === textarea)) return;
          lastWidth = width;
          if (!pane || typeof requestAnimationFrame === "undefined") {
            remeasure();
            return;
          }
          // Defer writes beyond observer delivery to avoid recursive resize in WebKit.
          if (resizeFrame !== null) return;
          resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            remeasure();
          });
        })
      : null;
  resizeObserver?.observe(textarea);
  if (pane) resizeObserver?.observe(pane);
  const mutations =
    pane && typeof globalThis.MutationObserver === "function"
      ? new globalThis.MutationObserver(remeasure)
      : null;
  if (pane) {
    mutations?.observe(pane, { childList: true });
    mutations?.observe(inner, { childList: true });
    mutations?.observe(card, { childList: true });
  }
  remeasure();

  return {
    syncText,
    disconnect() {
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeObserver?.disconnect();
      mutations?.disconnect();
    },
  };
}

interface ComposerHighlightSegment {
  readonly kind: "plain" | "slash" | "roster" | "voice-partial";
  readonly offset: number;
  readonly text: string;
}

function escapeHighlightRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Slash and roster tokens keep their own highlight where they meet `voiceLiveSpan`. */
export function tokenizeComposerHighlight(
  text: string,
  matchedRosters: ReadonlyArray<WireTeamRoster>,
  voiceLiveSpan: VoiceLiveSpan | null = null,
): ReadonlyArray<ComposerHighlightSegment> | null {
  if (text.length === 0) return null;

  const ranges: Array<{
    readonly start: number;
    readonly end: number;
    readonly kind: "slash" | "roster";
  }> = [];

  const leadingSlash = /^\/[^\s]+/u.exec(text);
  if (leadingSlash !== null) {
    ranges.push({ start: 0, end: leadingSlash[0].length, kind: "slash" });
  }

  for (const match of text.matchAll(/(?:^|\s)(@[^\s@]+)/gu)) {
    const token = match[1]!;
    const start = match.index + match[0].length - token.length;
    ranges.push({ start, end: start + token.length, kind: "roster" });
  }

  const keywords = [
    ...new Set(
      matchedRosters
        .flatMap((roster) => roster.keywords)
        .map((keyword) => keyword.trim())
        .filter((keyword) => keyword.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);

  if (keywords.length > 0) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{M}\\p{N}_])(?:${keywords.map(escapeHighlightRegex).join("|")})(?![\\p{L}\\p{M}\\p{N}_])`,
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      ranges.push({ start, end, kind: "roster" });
    }
  }

  const live =
    voiceLiveSpan && text.slice(voiceLiveSpan.start, voiceLiveSpan.end) ? voiceLiveSpan : null;
  if (ranges.length === 0 && live === null) return null;

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const segments: ComposerHighlightSegment[] = [];
  const push = (kind: "plain" | "voice-partial", start: number, end: number) => {
    if (end > start) segments.push({ kind, offset: start, text: text.slice(start, end) });
  };
  const pushUntokenized = (start: number, end: number) => {
    const liveStart = Math.min(end, Math.max(start, live?.start ?? end));
    const liveEnd = Math.min(end, Math.max(liveStart, live?.end ?? end));
    push("plain", start, liveStart);
    push("voice-partial", liveStart, liveEnd);
    push("plain", liveEnd, end);
  };
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    pushUntokenized(cursor, range.start);
    segments.push({
      kind: range.kind,
      offset: range.start,
      text: text.slice(range.start, range.end),
    });
    cursor = range.end;
  }
  pushUntokenized(cursor, text.length);
  return segments;
}

export function syncHighlightMirror(
  textarea: HTMLTextAreaElement | null,
  mirror: HTMLDivElement | null,
): void {
  if (!textarea || !mirror) return;
  mirror.scrollTop = textarea.scrollTop;
  mirror.scrollLeft = textarea.scrollLeft;
  const scrollbarWidth = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
  mirror.style.paddingRight = scrollbarWidth > 0 ? `calc(1rem + ${scrollbarWidth}px)` : "";
}

// Scrolling is allowed on very short panes. Keep popups in the same DOM subtree for
// keyboard routing, but outside those scroll clips in WebKit's top layer.
export function useComposerPopup(
  menuRef: RefObject<HTMLDivElement | null>,
  anchorRef: RefObject<HTMLElement | null>,
  kind: "permissions" | "slash" | "roster" | "seats" | null,
) {
  useTopLayerPopover({
    open: kind !== null,
    panelRef: menuRef,
    lifecycleKey: kind,
    mode: "imperative",
    setup: () => {
      const anchor = anchorRef.current;
      const shell = anchor?.closest<HTMLElement>("[data-composer-shell]") ?? null;
      return anchor && shell ? [shell, anchor] : null;
    },
    place: (menu) => {
      const anchor = anchorRef.current;
      const shell = anchor?.closest<HTMLElement>("[data-composer-shell]") ?? null;
      if (!anchor || !shell) return;
      const box = anchor.getBoundingClientRect();
      const frame = shell.getBoundingClientRect();
      const edge = 8;
      const available = Math.max(0, window.innerWidth - edge * 2);
      const isPermission = kind === "permissions";
      const width = Math.min(available, isPermission ? Math.min(314, frame.width) : box.width);
      const x = menu.dataset.align === "right" ? box.right - width : box.left;
      const left = Math.max(
        edge,
        Math.min(x, frame.right - width - edge, window.innerWidth - width - edge),
      );
      const top = Math.max(frame.top, box.top);
      const above = top - edge * 2;
      const below = window.innerHeight - box.bottom - edge * 2;
      const opensBelow = above < 200 && below > above;
      menu.style.width = width + "px";
      menu.style.left = left + "px";
      menu.style.top = opensBelow ? box.bottom + edge + "px" : "auto";
      menu.style.bottom = opensBelow ? "auto" : window.innerHeight - top + edge + "px";
      menu.style.maxHeight =
        Math.max(0, Math.min(isPermission ? 460 : 224, opensBelow ? below : above)) + "px";
    },
  });
}

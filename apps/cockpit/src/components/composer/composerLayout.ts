import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import type { RefObject } from "react";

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

export function elementBoxHeight(el: HTMLElement): number {
  const offset = el.offsetHeight;
  if (offset > 0) return offset;
  return el.getBoundingClientRect().height;
}

function resolveTextareaMinHeight(el: HTMLTextAreaElement): number {
  const computed = Number.parseFloat(globalThis.getComputedStyle(el).minHeight);
  return Number.isFinite(computed) && computed > 0 ? computed : DEFAULT_TEXTAREA_MIN_HEIGHT;
}

function measurePaneComposerBudget(
  shell: HTMLElement,
  inner: HTMLElement,
  card: HTMLElement,
  textarea: HTMLTextAreaElement,
): ComposerHeightBudget {
  const pane = shell.parentElement;
  if (pane === null || !pane.hasAttribute("data-chat-pane") || pane.clientHeight <= 0) {
    return { maxTextareaHeight: DEFAULT_TEXTAREA_MAX_HEIGHT, needsScrollFallback: false };
  }
  const minTextareaHeight = resolveTextareaMinHeight(textarea);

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
    cardExtras += elementBoxHeight(child);
  }

  return computeComposerHeightBudget({
    availableComposerHeight: Math.max(0, pane.clientHeight - reservedSiblings),
    composerChromeHeight: Math.ceil(shellPadY + innerExtras + cardOverhead + cardExtras),
    minTextareaHeight,
  });
}

function measureFallbackTextareaHeight(
  el: HTMLTextAreaElement,
  maxHeight = DEFAULT_TEXTAREA_MAX_HEIGHT,
  minHeight = DEFAULT_TEXTAREA_MIN_HEIGHT,
): void {
  el.style.height = "auto";
  const nextHeight = Math.min(maxHeight, Math.max(minHeight, el.scrollHeight));
  el.style.height = `${nextHeight}px`;
}

export function syncComposerLayoutHeight(
  shell: HTMLElement | null,
  inner: HTMLElement | null,
  card: HTMLElement | null,
  textarea: HTMLTextAreaElement | null,
): boolean {
  if (!textarea) return false;
  let maxHeight = DEFAULT_TEXTAREA_MAX_HEIGHT;
  let needsScroll = false;
  let constrained = false;
  if (shell && inner && card) {
    const pane = shell.parentElement;
    if (pane !== null && pane.hasAttribute("data-chat-pane") && pane.clientHeight > 0) {
      const budget = measurePaneComposerBudget(shell, inner, card, textarea);
      maxHeight = budget.maxTextareaHeight;
      needsScroll = budget.needsScrollFallback;
      constrained = true;
    }
  }
  if (shell) {
    if (constrained) {
      shell.style.setProperty("--hud-composer-input-max", `${maxHeight}px`);
    } else {
      shell.style.removeProperty("--hud-composer-input-max");
    }
    if (needsScroll) {
      shell.setAttribute("data-composer-scroll", "true");
    } else {
      shell.removeAttribute("data-composer-scroll");
    }
  }
  if (textarea.value.length === 0) {
    textarea.style.height = "";
    return needsScroll;
  }
  if (supportsFieldSizingContent()) return needsScroll;
  measureFallbackTextareaHeight(textarea, maxHeight, resolveTextareaMinHeight(textarea));
  return needsScroll;
}

interface ComposerHighlightSegment {
  readonly kind: "plain" | "slash" | "roster";
  readonly offset: number;
  readonly text: string;
}

function escapeHighlightRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function tokenizeComposerHighlight(
  text: string,
  matchedRosters: ReadonlyArray<WireTeamRoster>,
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

  if (ranges.length === 0) return null;

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const segments: ComposerHighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) {
      segments.push({ kind: "plain", offset: cursor, text: text.slice(cursor, range.start) });
    }
    segments.push({
      kind: range.kind,
      offset: range.start,
      text: text.slice(range.start, range.end),
    });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: "plain", offset: cursor, text: text.slice(cursor) });
  }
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

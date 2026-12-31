import { useSyncExternalStore } from "react";

import type { WireOrchestrationV2ChiefOfStaffScope } from "@hobotnica/contracts/cockpitWireTypes";

import { createExternalStoreCache } from "./externalStoreCache.ts";

export interface ContextMenuActionItem {
  readonly kind: "action";
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly checked?: boolean;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface ContextMenuSeparatorItem {
  readonly kind: "separator";
  readonly id: string;
}

export interface ContextMenuSubmenuItem {
  readonly kind: "submenu";
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly items: ReadonlyArray<ContextMenuItem>;
}

export type ContextMenuItem =
  | ContextMenuActionItem
  | ContextMenuSeparatorItem
  | ContextMenuSubmenuItem;

export type ThreadMenuMove = "top" | "up" | "down";

export interface ThreadMenuReorder {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMove: (move: ThreadMenuMove) => void;
}

export interface ThreadMenuMissionFilter {
  readonly active: boolean;
  readonly onToggle: () => void;
}

export type ContextMenuPayload =
  | {
      readonly kind: "custom";
      readonly label: string;
      readonly items: ReadonlyArray<ContextMenuItem>;
    }
  | {
      readonly kind: "nav-row";
      readonly rowEl: HTMLElement;
      readonly onStartDraft: (projectId?: string | null) => void;
      readonly onSelect: (threadId: string) => void;
      readonly onRename: (threadId: string) => void;
      readonly onRequestDelete: (threadId: string) => void;
      /** Asks before the role moves away from another thread. */
      readonly onRequestChiefOfStaffReplace?:
        | ((threadId: string, scope: WireOrchestrationV2ChiefOfStaffScope) => void)
        | undefined;
      readonly reorder?: ThreadMenuReorder | undefined;
      /** Present on a Chief of Staff row whose launched missions the rail can isolate. */
      readonly missionFilter?: ThreadMenuMissionFilter | undefined;
    }
  | {
      readonly kind: "thread";
      readonly threadId: string;
      readonly onRename?: ((threadId: string) => void) | undefined;
    }
  | {
      readonly kind: "workspace";
      readonly target: Element | null;
      readonly isDesktopSidebarCollapsed: boolean;
      readonly onStartDraft: (projectId?: string | null) => void;
    };

export interface ContextMenuState {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly align: "start" | "end";
  /** The payload the menu opened with, which identifies its opener. Render `useContextMenuPayload`. */
  readonly payload: ContextMenuPayload;
  readonly anchorElement: HTMLElement | null;
}

export interface OpenContextMenuOptions {
  readonly returnFocusTo?: HTMLElement | null;
  readonly align?: "start" | "end";
  /** The trigger the menu hangs from: only scrolling one of its ancestors dismisses the menu. */
  readonly anchorElement?: HTMLElement;
}

let currentMenu: ContextMenuState | null = null;
// Held apart from currentMenu so an update re-renders only the menu, not the App hosting it: an
// opener that rebuilds its items on every App render would otherwise loop.
let livePayload: ContextMenuPayload | null = null;
let returnFocusTarget: HTMLElement | null = null;
let nextMenuId = 1;
const { subscribe, notify } = createExternalStoreCache();

function readFocusedElement(): HTMLElement | null {
  const active = globalThis.document?.activeElement;
  return active instanceof HTMLElement && active !== globalThis.document?.body ? active : null;
}

export function openContextMenu(
  x: number,
  y: number,
  payload: ContextMenuPayload,
  options?: OpenContextMenuOptions,
): void {
  if (options?.returnFocusTo !== undefined) {
    returnFocusTarget = options.returnFocusTo;
  } else if (currentMenu === null) {
    // Re-opening over a live menu keeps the original trigger; focus is inside the old menu.
    returnFocusTarget = readFocusedElement();
  }
  currentMenu = {
    id: nextMenuId++,
    x,
    y,
    align: options?.align ?? "start",
    payload,
    anchorElement: options?.anchorElement ?? null,
  };
  livePayload = payload;
  notify();
}

/** Replaces the content of the menu opened with `opened`, keeping its position and focus. */
export function updateContextMenu(opened: ContextMenuPayload, next: ContextMenuPayload): void {
  if (currentMenu?.payload !== opened) return;
  livePayload = next;
  notify();
}

export function closeContextMenu(options?: { readonly restoreFocus?: boolean }): void {
  if (currentMenu === null) return;
  const focusTarget = returnFocusTarget;
  currentMenu = null;
  livePayload = null;
  returnFocusTarget = null;
  notify();
  if (options?.restoreFocus === true && focusTarget?.isConnected) {
    focusTarget.focus({ preventScroll: true });
  }
}

export function getContextMenuState(): ContextMenuState | null {
  return currentMenu;
}

export function resetContextMenuForTest(): void {
  const wasOpen = currentMenu !== null;
  currentMenu = null;
  livePayload = null;
  returnFocusTarget = null;
  nextMenuId = 1;
  lastPointerPress = null;
  if (wasOpen) notify();
}

export function useContextMenuState(): ContextMenuState | null {
  return useSyncExternalStore(subscribe, getContextMenuState, getContextMenuState);
}

export function useContextMenuPayload(menu: ContextMenuState): ContextMenuPayload {
  const read = () => (currentMenu === menu && livePayload !== null ? livePayload : menu.payload);
  return useSyncExternalStore(subscribe, read, read);
}

export function useIsContextMenuOpen(matches: (payload: ContextMenuPayload) => boolean): boolean {
  const read = () => currentMenu !== null && matches(currentMenu.payload);
  return useSyncExternalStore(subscribe, read, read);
}

export function isNativeEditableContextTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, [contenteditable=""], [contenteditable="true"]') !== null
  );
}

const POINTER_PRESS_MAX_AGE_MS = 2_000;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta"]);
let lastPointerPress: {
  readonly button: number;
  readonly shiftKey: boolean;
  readonly timeStamp: number;
} | null = null;

function recordPointerPress(event: MouseEvent): void {
  lastPointerPress = { button: event.button, shiftKey: event.shiftKey, timeStamp: event.timeStamp };
}

globalThis.window?.addEventListener("pointerdown", recordPointerPress, true);
globalThis.window?.addEventListener("mousedown", recordPointerPress, true);
globalThis.window?.addEventListener(
  "keydown",
  (event) => {
    if (!MODIFIER_KEYS.has(event.key)) lastPointerPress = null;
  },
  true,
);

function isRecentSecondaryPress(timeStamp: number): boolean {
  return (
    lastPointerPress !== null &&
    lastPointerPress.button === 2 &&
    timeStamp - lastPointerPress.timeStamp <= POINTER_PRESS_MAX_AGE_MS
  );
}

/** Shift+right-click keeps the native menu as a DevTools escape hatch. Shift+F10 also sets
    shiftKey, and WebKitGTK reports it as button 2, so only a real secondary-button press counts. */
export function prefersNativeContextMenu(
  event: Pick<MouseEvent, "shiftKey" | "button" | "timeStamp">,
): boolean {
  return (
    event.shiftKey &&
    event.button === 2 &&
    lastPointerPress?.shiftKey === true &&
    isRecentSecondaryPress(event.timeStamp)
  );
}

/** Keyboard opens (Shift+F10, Menu key) report (0, 0); anchor those to the focused element. */
export function resolveContextMenuCoords(
  event: Pick<MouseEvent, "clientX" | "clientY" | "timeStamp">,
  anchorEl: Element | null,
): { readonly x: number; readonly y: number } {
  if (
    event.clientX !== 0 ||
    event.clientY !== 0 ||
    anchorEl === null ||
    isRecentSecondaryPress(event.timeStamp)
  ) {
    return { x: event.clientX, y: event.clientY };
  }
  const rect = anchorEl.getBoundingClientRect();
  return { x: rect.left + Math.min(rect.width / 2, 24), y: rect.bottom };
}

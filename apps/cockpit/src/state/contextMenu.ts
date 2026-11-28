import { useSyncExternalStore } from "react";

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

export type ContextMenuPayload =
  | {
      readonly kind: "custom";
      readonly label: string;
      readonly items: ReadonlyArray<ContextMenuItem>;
    }
  | {
      readonly kind: "nav-row";
      readonly rowEl: HTMLElement;
      readonly nowMs: number;
      readonly onStartDraft: (projectId?: string | null) => void;
      readonly onSelect: (threadId: string) => void;
      readonly onRename: (threadId: string) => void;
      readonly onRequestDelete: (threadId: string) => void;
      readonly onCloseOverlay?: (() => void) | undefined;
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
  readonly payload: ContextMenuPayload;
}

let currentMenu: ContextMenuState | null = null;
let nextMenuId = 1;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function openContextMenu(x: number, y: number, payload: ContextMenuPayload): void {
  currentMenu = { id: nextMenuId++, x, y, payload };
  notify();
}

export function closeContextMenu(): void {
  if (currentMenu === null) return;
  currentMenu = null;
  notify();
}

export function getContextMenuState(): ContextMenuState | null {
  return currentMenu;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useContextMenuState(): ContextMenuState | null {
  return useSyncExternalStore(subscribe, getContextMenuState, getContextMenuState);
}

export function isNativeEditableContextTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, [contenteditable=""], [contenteditable="true"]') !== null
  );
}

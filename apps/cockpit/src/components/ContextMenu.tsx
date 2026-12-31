import { Check, ChevronRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useT } from "../i18n/index.ts";
import { isImeKeyEvent } from "../state/cockpitHelpers.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import {
  closeContextMenu,
  useContextMenuPayload,
  type ContextMenuItem,
  type ContextMenuState,
  type ContextMenuSubmenuItem,
} from "../state/contextMenu.ts";
import { resolveContextMenuContent } from "./contextMenuBuilders.ts";

const VIEWPORT_MARGIN_PX = 8;
const SUBMENU_OVERLAP_PX = 4;
const FALLBACK_MENU_WIDTH_PX = 216;
const FALLBACK_MENU_HEIGHT_PX = 220;

export interface ContextMenuProps {
  readonly menu: ContextMenuState;
}

interface SubmenuPlacement {
  readonly id: string;
  readonly left: number;
  readonly top: number;
  readonly anchorRect: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
  };
}

function clampMenuCoords(
  x: number,
  y: number,
  width: number,
  height: number,
): { readonly left: number; readonly top: number } {
  const viewportWidth = globalThis.window?.innerWidth || 1280;
  const viewportHeight = globalThis.window?.innerHeight || 800;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportWidth - width - VIEWPORT_MARGIN_PX);
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewportHeight - height - VIEWPORT_MARGIN_PX);
  return {
    left: Math.min(Math.max(VIEWPORT_MARGIN_PX, x), maxLeft),
    top: Math.min(Math.max(VIEWPORT_MARGIN_PX, y), maxTop),
  };
}

function resolveSubmenuCoords(
  anchorRect: SubmenuPlacement["anchorRect"],
  width: number,
  height: number,
): { readonly left: number; readonly top: number } {
  const viewportWidth = globalThis.window?.innerWidth || 1280;
  const viewportHeight = globalThis.window?.innerHeight || 800;
  const preferRight = anchorRect.right - SUBMENU_OVERLAP_PX;
  const left =
    preferRight + width + VIEWPORT_MARGIN_PX <= viewportWidth
      ? preferRight
      : Math.max(VIEWPORT_MARGIN_PX, anchorRect.left - width + SUBMENU_OVERLAP_PX);
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewportHeight - height - VIEWPORT_MARGIN_PX);
  const top = Math.min(Math.max(VIEWPORT_MARGIN_PX, anchorRect.top - 4), maxTop);
  return { left, top };
}

const MENU_ITEM_SELECTOR = 'button[role^="menuitem"]:not(:disabled)';

function focusMenuItem(container: HTMLDivElement | null, direction: "first" | "last"): void {
  const buttons = Array.from(
    container?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [],
  );
  if (buttons.length === 0) return;
  const target = direction === "first" ? buttons[0] : buttons.at(-1);
  target?.focus();
}

function handleVerticalMenuKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  container: HTMLDivElement | null,
): boolean {
  const buttons = Array.from(
    container?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? [],
  );
  if (buttons.length === 0) return false;
  const currentIdx = buttons.findIndex((item) => item === globalThis.document?.activeElement);

  if (event.key === "ArrowDown") {
    event.preventDefault();
    buttons[(currentIdx + 1) % buttons.length]?.focus();
    return true;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    const prevIdx = currentIdx === -1 ? buttons.length - 1 : currentIdx - 1;
    buttons[(prevIdx + buttons.length) % buttons.length]?.focus();
    return true;
  }
  if (event.key === "Home") {
    event.preventDefault();
    buttons[0]?.focus();
    return true;
  }
  if (event.key === "End") {
    event.preventDefault();
    buttons.at(-1)?.focus();
    return true;
  }
  return false;
}

export function ContextMenu({ menu }: ContextMenuProps) {
  const t = useT("palette");
  const payload = useContextMenuPayload(menu);
  const { label, items } = useMemo(() => resolveContextMenuContent(payload, t), [payload, t]);
  const { anchorElement } = menu;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const primaryMenuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const submenuTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const focusSubmenuOnOpenRef = useRef(false);

  const initialPosition = useMemo(
    () =>
      clampMenuCoords(
        menu.align === "end" ? menu.x - FALLBACK_MENU_WIDTH_PX : menu.x,
        menu.y,
        FALLBACK_MENU_WIDTH_PX,
        FALLBACK_MENU_HEIGHT_PX,
      ),
    [menu.align, menu.x, menu.y],
  );
  const [openSubmenu, setOpenSubmenu] = useState<SubmenuPlacement | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clamps floating primary menu coordinates to measured DOM bounds and focuses menu for keyboard navigation
  useLayoutEffect(() => {
    const el = primaryMenuRef.current;
    if (!el) return;
    const width = el.offsetWidth || FALLBACK_MENU_WIDTH_PX;
    const height = el.offsetHeight || FALLBACK_MENU_HEIGHT_PX;
    const clamped = clampMenuCoords(
      menu.align === "end" ? menu.x - width : menu.x,
      menu.y,
      width,
      height,
    );
    el.style.left = `${clamped.left}px`;
    el.style.top = `${clamped.top}px`;
    el.focus({ preventScroll: true });
  }, [menu.align, menu.x, menu.y]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clamps floating submenu coordinates to measured DOM bounds and focuses first item on keyboard open
  useLayoutEffect(() => {
    const el = submenuRef.current;
    if (openSubmenu === null || !el) return;
    const width = el.offsetWidth || FALLBACK_MENU_WIDTH_PX;
    const height = el.offsetHeight || FALLBACK_MENU_HEIGHT_PX;
    const clamped = resolveSubmenuCoords(openSubmenu.anchorRect, width, height);
    el.style.left = `${clamped.left}px`;
    el.style.top = `${clamped.top}px`;
    if (focusSubmenuOnOpenRef.current) {
      focusSubmenuOnOpenRef.current = false;
      focusMenuItem(el, "first");
    }
  }, [openSubmenu]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- a live item update can remove or disable the focused item, which would strand keyboard navigation outside the menu
  useLayoutEffect(() => {
    const active = globalThis.document?.activeElement ?? null;
    const focusLost =
      active === null ||
      active === globalThis.document?.body ||
      (rootRef.current?.contains(active) === true && active.matches(":disabled"));
    if (focusLost) primaryMenuRef.current?.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers the open menu with the shared Escape layer stack and closes it on outside interaction
  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      closeContextMenu();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Tab" && !isImeKeyEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        closeContextMenu({ restoreFocus: true });
      }
    };
    const handleScroll = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && rootRef.current?.contains(target)) return;
      // Streaming output auto-scrolls the timeline, which does not move an anchored menu's trigger.
      if (target && anchorElement && !target.contains(anchorElement)) return;
      closeContextMenu();
    };
    const handleDismiss = () => {
      closeContextMenu();
    };

    const popEscapeLayer = pushEscapeLayer(() => closeContextMenu({ restoreFocus: true }));
    globalThis.document?.addEventListener("mousedown", handlePointerDown, true);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    globalThis.window?.addEventListener("scroll", handleScroll, true);
    globalThis.window?.addEventListener("resize", handleDismiss);
    globalThis.window?.addEventListener("blur", handleDismiss);
    return () => {
      popEscapeLayer();
      globalThis.document?.removeEventListener("mousedown", handlePointerDown, true);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
      globalThis.window?.removeEventListener("scroll", handleScroll, true);
      globalThis.window?.removeEventListener("resize", handleDismiss);
      globalThis.window?.removeEventListener("blur", handleDismiss);
    };
  }, [anchorElement]);

  const triggerSubmenu = useCallback(
    (item: ContextMenuSubmenuItem, buttonEl: HTMLButtonElement | null, focusInside: boolean) => {
      if (item.disabled || buttonEl === null) return;
      const rect = buttonEl.getBoundingClientRect();
      const anchorRect = {
        left: rect.left,
        right: rect.right,
        top: rect.top,
      };
      const initial = resolveSubmenuCoords(
        anchorRect,
        FALLBACK_MENU_WIDTH_PX,
        FALLBACK_MENU_HEIGHT_PX,
      );
      focusSubmenuOnOpenRef.current = focusInside;
      setOpenSubmenu({
        id: item.id,
        left: initial.left,
        top: initial.top,
        anchorRect,
      });
    },
    [],
  );

  const renderMenuItems = (items: ReadonlyArray<ContextMenuItem>, isSubmenu: boolean) =>
    items.map((item) => {
      if (item.kind === "separator") {
        return (
          <div
            key={item.id}
            role="separator"
            className="my-1 border-t border-[var(--hairline-subtle)]"
          />
        );
      }

      if (item.kind === "submenu") {
        const isOpen = openSubmenu?.id === item.id;
        return (
          <button
            key={item.id}
            ref={(el) => {
              if (el) {
                submenuTriggerRefs.current.set(item.id, el);
              } else {
                submenuTriggerRefs.current.delete(item.id);
              }
            }}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={isOpen}
            disabled={item.disabled}
            onMouseEnter={(event) => {
              triggerSubmenu(item, event.currentTarget, false);
            }}
            onFocus={() => {
              if (openSubmenu !== null && openSubmenu.id !== item.id) {
                setOpenSubmenu(null);
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              triggerSubmenu(item, event.currentTarget, true);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                event.stopPropagation();
                triggerSubmenu(item, event.currentTarget, true);
              }
            }}
            className={`flex w-full cursor-pointer items-center justify-between gap-4 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors focus:outline-none disabled:cursor-not-allowed disabled:opacity-40 ${
              isOpen
                ? "bg-[var(--surface-hover)] text-[var(--ink-primary)]"
                : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)]"
            }`}
          >
            <span className="truncate">{item.label}</span>
            <ChevronRight
              className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
          </button>
        );
      }

      return (
        <button
          key={item.id}
          type="button"
          role={item.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked}
          title={item.label}
          disabled={item.disabled}
          onMouseEnter={() => {
            if (!isSubmenu && openSubmenu !== null) {
              setOpenSubmenu(null);
            }
          }}
          onFocus={() => {
            if (!isSubmenu && openSubmenu !== null) {
              setOpenSubmenu(null);
            }
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (item.disabled) return;
            closeContextMenu({ restoreFocus: true });
            item.onSelect();
          }}
          className={`flex w-full cursor-pointer items-center justify-between gap-4 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left transition-colors focus:outline-none disabled:cursor-not-allowed disabled:opacity-40 ${
            item.danger
              ? "text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] focus:bg-[var(--status-failed-surface)]"
              : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)]"
          }`}
        >
          <span className="truncate">{item.label}</span>
          {item.checked ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" aria-hidden="true" />
          ) : item.shortcut ? (
            <span className="shrink-0 font-mono text-[11px] text-[var(--ink-muted)]">
              {item.shortcut}
            </span>
          ) : null}
        </button>
      );
    });

  if (items.length === 0) return null;

  // An open submenu follows the rebuilt items: relabelled on a language switch, gone with its item.
  const liveSubmenu =
    openSubmenu === null
      ? undefined
      : items.find(
          (item): item is ContextMenuSubmenuItem =>
            item.kind === "submenu" && item.id === openSubmenu.id && !item.disabled,
        );

  return (
    <div
      ref={rootRef}
      data-context-menu-root="true"
      onContextMenu={(event) => {
        event.preventDefault();
      }}
    >
      <div
        ref={primaryMenuRef}
        role="menu"
        tabIndex={-1}
        aria-label={label}
        data-context-menu="primary"
        style={{ left: `${initialPosition.left}px`, top: `${initialPosition.top}px` }}
        onKeyDown={(event) => {
          handleVerticalMenuKeyDown(event, primaryMenuRef.current);
        }}
        className="fixed z-[var(--z-critical)] max-h-[calc(100vh-16px)] min-w-[204px] max-w-[280px] overflow-x-hidden overflow-y-auto rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 text-xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)] focus:outline-none"
      >
        {renderMenuItems(items, false)}
      </div>

      {openSubmenu !== null && liveSubmenu !== undefined ? (
        <div
          ref={submenuRef}
          role="menu"
          aria-label={liveSubmenu.label}
          data-context-menu="submenu"
          style={{
            left: `${openSubmenu.left}px`,
            top: `${openSubmenu.top}px`,
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              event.stopPropagation();
              const trigger = submenuTriggerRefs.current.get(openSubmenu.id);
              setOpenSubmenu(null);
              trigger?.focus();
              return;
            }
            handleVerticalMenuKeyDown(event, submenuRef.current);
          }}
          className="fixed z-[var(--z-critical)] max-h-[calc(100vh-16px)] min-w-[196px] max-w-[264px] overflow-x-hidden overflow-y-auto rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 text-xs text-[var(--ink-primary)] shadow-[var(--shadow-popover)]"
        >
          {renderMenuItems(liveSubmenu.items, true)}
        </div>
      ) : null}
    </div>
  );
}

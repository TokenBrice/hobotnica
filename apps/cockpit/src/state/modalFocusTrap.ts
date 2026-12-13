import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const containerHasLayout =
    typeof container.getClientRects === "function" && container.getClientRects().length > 0;
  const hasComputedStyle = typeof globalThis.getComputedStyle === "function";
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hidden || el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") {
      return false;
    }
    let current: HTMLElement | null = el;
    while (current !== null && current !== container) {
      if (
        current.hidden ||
        current.hasAttribute("inert") ||
        current.getAttribute("aria-hidden") === "true"
      ) {
        return false;
      }
      if (hasComputedStyle) {
        const style = globalThis.getComputedStyle(current);
        if (style.display === "none" || style.visibility === "hidden") {
          return false;
        }
      }
      current = current.parentElement;
    }
    if (
      containerHasLayout &&
      typeof el.getClientRects === "function" &&
      el.getClientRects().length === 0
    ) {
      return false;
    }
    return true;
  });
}

export function handleModalFocusTrap(
  event: KeyboardEvent | ReactKeyboardEvent,
  container: HTMLElement | null,
): void {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || !container) {
    return;
  }
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = globalThis.document?.activeElement;
  const activeInside = active instanceof HTMLElement && container.contains(active);

  if (event.shiftKey) {
    if (!activeInside || active === first || active === container) {
      event.preventDefault();
      last.focus();
    }
  } else if (!activeInside || active === last || active === container) {
    event.preventDefault();
    first.focus();
  }
}

export function useRestoreFocus(
  open: boolean,
  initialFocusRef?: RefObject<HTMLElement | null>,
  getOpener?: () => HTMLElement | undefined,
): void {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- captures active element on open, focuses initial target if provided, and restores focus on close or unmount
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const restoreTarget = previousFocusRef.current;
        previousFocusRef.current = null;
        if (restoreTarget && restoreTarget.isConnected) {
          restoreTarget.focus();
        }
      }
      return;
    }

    wasOpenRef.current = true;
    const active = getOpener?.() ?? globalThis.document?.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
    initialFocusRef?.current?.focus();

    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const restoreTarget = previousFocusRef.current;
        previousFocusRef.current = null;
        if (restoreTarget && restoreTarget.isConnected) {
          restoreTarget.focus();
        }
      }
    };
  }, [initialFocusRef, open, getOpener]);
}

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { pushEscapeLayer } from "../state/escapeLayers.ts";

/** Whether the current environment implements the native HTML Popover API. */
export function supportsTopLayerPopover(): boolean {
  return (
    typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function"
  );
}

export interface UseTopLayerPopoverOptions {
  readonly open: boolean;
  readonly panelRef: RefObject<HTMLElement | null>;
  /**
   * Optional identity key; changing it while open re-runs the popover lifecycle
   * (for example switching popup kind or alignment/placement).
   */
  readonly lifecycleKey?: string | number | null | undefined;
  /**
   * `"imperative"` sets/clears `popover="manual"` and aborts if `showPopover` fails;
   * `"attribute"` uses JSX `popover` and still places on fallback; `"none"` only positions.
   */
  readonly mode: "imperative" | "attribute" | "none";
  /** When `mode === "attribute"`, removes the `popover` attribute if `showPopover()` throws. */
  readonly removeAttributeOnShowError?: boolean | undefined;
  /**
   * Runs before promoting/placing the panel. Return `null` to skip this cycle, or a list of
   * elements to observe with `ResizeObserver`.
   */
  readonly setup?:
    | ((panel: HTMLElement) => ReadonlyArray<Element | null | undefined> | null)
    | undefined;
  /** Positions the open panel on initial open, resize, ancestor scroll, and observed resizes. */
  readonly place: (panel: HTMLElement) => void;
  /** Where to listen for capture-phase scroll events; defaults to `"document"`. */
  readonly scrollTarget?: "document" | "window" | undefined;
  /** Runs during effect cleanup after observers/listeners are removed and `hidePopover` finishes. */
  readonly onCleanup?: (() => void) | undefined;
}

/**
 * Unifies top-layer `popover="manual"` promotion, viewport/ancestor-scroll/ResizeObserver
 * positioning, and safe `<Activity>`/detach teardown across cockpit popovers.
 */
export function useTopLayerPopover({
  open,
  panelRef,
  lifecycleKey,
  mode,
  removeAttributeOnShowError = false,
  setup,
  place,
  scrollTarget = "document",
  onCleanup,
}: UseTopLayerPopoverOptions): void {
  const callbacksRef = useRef({ setup, place, onCleanup });
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest placement callbacks in a ref so parent re-renders never tear down and re-show the top-layer popover
  useLayoutEffect(() => {
    callbacksRef.current = { setup, place, onCleanup };
  });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs the top-layer popover lifecycle and fixed bounds with layout, scroll, and resize events while open
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || lifecycleKey === null || panel === null) return;
    if (mode === "imperative" && typeof panel.showPopover !== "function") return;

    const observed = callbacksRef.current.setup ? callbacksRef.current.setup(panel) : [];
    if (observed === null) return;

    if (mode === "imperative") {
      panel.setAttribute("popover", "manual");
      try {
        panel.showPopover();
      } catch {
        panel.removeAttribute("popover");
        return;
      }
    } else if (mode === "attribute" && panel.hasAttribute("popover")) {
      try {
        panel.showPopover();
      } catch {
        if (removeAttributeOnShowError) {
          panel.removeAttribute("popover");
        }
      }
    }

    const runPlace = () => callbacksRef.current.place(panel);
    runPlace();

    const handleScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !panel.contains(event.target)) {
        runPlace();
      }
    };

    const observer =
      observed.length > 0 && typeof globalThis.ResizeObserver !== "undefined"
        ? new globalThis.ResizeObserver(runPlace)
        : null;
    if (observer !== null) {
      for (const target of observed) {
        if (target) observer.observe(target);
      }
    }

    globalThis.window?.addEventListener("resize", runPlace);
    const scrollHost = scrollTarget === "window" ? globalThis.window : globalThis.document;
    scrollHost?.addEventListener("scroll", handleScroll, true);

    return () => {
      observer?.disconnect();
      globalThis.window?.removeEventListener("resize", runPlace);
      scrollHost?.removeEventListener("scroll", handleScroll, true);
      if (mode === "imperative") {
        if (panel.isConnected) {
          try {
            panel.hidePopover?.();
          } catch {
            // Detach or `<Activity mode="hidden">` can close the top-layer popover before cleanup.
          }
        }
        panel.removeAttribute("popover");
        panel.removeAttribute("style");
      } else if (mode === "attribute") {
        if (panel.isConnected && panel.hasAttribute("popover")) {
          try {
            panel.hidePopover?.();
          } catch {
            // Detach or `<Activity mode="hidden">` can close the top-layer popover before cleanup.
          }
        }
      }
      callbacksRef.current.onCleanup?.();
    };
  }, [lifecycleKey, mode, open, panelRef, removeAttributeOnShowError, scrollTarget]);
}

export interface UsePopoverDismissOptions {
  readonly open: boolean;
  /** Return `true` when the press target belongs inside the popover/trigger and should not dismiss. */
  readonly isInside: (target: EventTarget | null) => boolean;
  readonly onOutsideDismiss: () => void;
  /** Optional Escape-layer callback registered with `pushEscapeLayer`. */
  readonly onEscape?: (() => boolean | void) | undefined;
  readonly event?: "mousedown" | "pointerdown" | undefined;
  readonly capture?: boolean | undefined;
}

/**
 * Registers an open popover's outside-press dismissal (ignoring clicks inside a root context menu)
 * and optional Escape-layer handler in one lifecycle effect.
 */
export function usePopoverDismiss({
  open,
  isInside,
  onOutsideDismiss,
  onEscape,
  event = "mousedown",
  capture = false,
}: UsePopoverDismissOptions): void {
  const callbacksRef = useRef({ isInside, onOutsideDismiss, onEscape });
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest dismiss callbacks in a ref so listeners stay stable while the popover is open
  useLayoutEffect(() => {
    callbacksRef.current = { isInside, onOutsideDismiss, onEscape };
  });

  const hasEscape = onEscape !== undefined;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- registers outside-press and Escape-layer dismissal while the popover is open
  useEffect(() => {
    if (!open) return;
    const handleOutsidePress = (pressEvent: Event) => {
      const target = pressEvent.target;
      if (target instanceof Element && target.closest("[data-context-menu-root]")) return;
      if (callbacksRef.current.isInside(target)) return;
      callbacksRef.current.onOutsideDismiss();
    };
    const popEscapeLayer = hasEscape
      ? pushEscapeLayer(() => callbacksRef.current.onEscape?.())
      : null;
    globalThis.document?.addEventListener(event, handleOutsidePress, capture);
    return () => {
      globalThis.document?.removeEventListener(event, handleOutsidePress, capture);
      popEscapeLayer?.();
    };
  }, [capture, event, hasEscape, open]);
}

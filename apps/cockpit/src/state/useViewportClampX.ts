import { useLayoutEffect, useState, type RefObject } from "react";

function parseTranslateX(transform: string): number {
  const match = /translateX\((-?\d+(?:\.\d+)?)px\)/u.exec(transform);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function useViewportClampX(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  marginPx = 8,
  anchorKey = "",
): number {
  const [shiftState, setShiftState] = useState<{
    readonly anchorKey: string;
    readonly shiftX: number;
  }>({ anchorKey, shiftX: 0 });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clamps horizontal popover translateX within viewport margins on open, anchor change, and window resize
  useLayoutEffect(() => {
    if (!open) return;

    const clampToViewport = () => {
      const el = ref.current;
      const viewportWidth = globalThis.window?.innerWidth;
      if (!el || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const currentShift = parseTranslateX(el.style.transform);
      const baseLeft = rect.left - currentShift;
      const baseRight = rect.right - currentShift;
      const maxRight = viewportWidth - marginPx;
      let nextShift = 0;
      if (rect.width > viewportWidth - marginPx * 2 || baseLeft < marginPx) {
        nextShift = marginPx - baseLeft;
      } else if (baseRight > maxRight) {
        nextShift = maxRight - baseRight;
      }
      const clampedShift = Math.abs(nextShift) < 1e-6 ? 0 : nextShift;
      setShiftState((prev) =>
        prev.anchorKey === anchorKey && prev.shiftX === clampedShift
          ? prev
          : { anchorKey, shiftX: clampedShift },
      );
    };

    clampToViewport();
    globalThis.window?.addEventListener("resize", clampToViewport);
    return () => {
      globalThis.window?.removeEventListener("resize", clampToViewport);
    };
  }, [anchorKey, marginPx, open, ref]);

  return open && shiftState.anchorKey === anchorKey ? shiftState.shiftX : 0;
}

export interface ViewportVerticalFit {
  readonly placement: "top" | "bottom";
  readonly maxHeightPx: number | null;
}

const POPOVER_ANCHOR_GAP_PX = 6;

// Flips an anchored popover to the roomier side and caps its height so it never clips at 125-150% zoom.
export function useViewportFlipY(
  ref: RefObject<HTMLElement | null>,
  preferred: "top" | "bottom",
  marginPx = 8,
): ViewportVerticalFit {
  const [fitState, setFitState] = useState<
    ViewportVerticalFit & { readonly preferred: "top" | "bottom" }
  >({ preferred, placement: preferred, maxHeightPx: null });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- measures anchor space above/below on open, window resize, and popover ResizeObserver changes to flip and height-clamp the popover before paint
  useLayoutEffect(() => {
    const fitToViewport = () => {
      const el = ref.current;
      const anchor = el?.parentElement;
      const viewportHeight = globalThis.window?.innerHeight;
      if (!el || !anchor || !Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
      const appliedMaxHeight = el.style.maxHeight;
      el.style.maxHeight = "";
      const naturalHeight = el.getBoundingClientRect().height;
      el.style.maxHeight = appliedMaxHeight;
      if (naturalHeight <= 0) return;
      const anchorRect = anchor.getBoundingClientRect();
      const spaceAbove = anchorRect.top - marginPx - POPOVER_ANCHOR_GAP_PX;
      const spaceBelow = viewportHeight - anchorRect.bottom - marginPx - POPOVER_ANCHOR_GAP_PX;
      const preferredSpace = preferred === "top" ? spaceAbove : spaceBelow;
      const otherSpace = preferred === "top" ? spaceBelow : spaceAbove;
      const flip = naturalHeight > preferredSpace && otherSpace > preferredSpace;
      const placement = flip ? (preferred === "top" ? "bottom" : "top") : preferred;
      const space = flip ? otherSpace : preferredSpace;
      const maxHeightPx = naturalHeight > space ? Math.max(0, Math.floor(space)) : null;
      setFitState((prev) =>
        prev.preferred === preferred &&
        prev.placement === placement &&
        prev.maxHeightPx === maxHeightPx
          ? prev
          : { preferred, placement, maxHeightPx },
      );
    };

    fitToViewport();
    const el = ref.current;
    const observer =
      el && typeof globalThis.ResizeObserver !== "undefined"
        ? new globalThis.ResizeObserver(fitToViewport)
        : null;
    if (el) observer?.observe(el);
    globalThis.window?.addEventListener("resize", fitToViewport);
    return () => {
      observer?.disconnect();
      globalThis.window?.removeEventListener("resize", fitToViewport);
    };
  }, [marginPx, preferred, ref]);

  return fitState.preferred === preferred
    ? { placement: fitState.placement, maxHeightPx: fitState.maxHeightPx }
    : { placement: preferred, maxHeightPx: null };
}

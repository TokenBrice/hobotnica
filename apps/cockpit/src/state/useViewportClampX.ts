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

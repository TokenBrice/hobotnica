import { useCallback, useMemo, type RefObject } from "react";

import { useObservedMeasurement } from "./useElementSize.ts";

interface ViewportClampShift {
  readonly anchorKey: string;
  readonly shiftX: number;
}

const sameClampShift = (prev: ViewportClampShift, next: ViewportClampShift) =>
  prev.anchorKey === next.anchorKey && prev.shiftX === next.shiftX;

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
  const initialValue = useMemo<ViewportClampShift>(() => ({ anchorKey, shiftX: 0 }), [anchorKey]);
  const measure = useCallback((): ViewportClampShift | undefined => {
    const el = ref.current;
    const viewportWidth = globalThis.window?.innerWidth;
    if (!el || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return undefined;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return undefined;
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
    return { anchorKey, shiftX: clampedShift };
  }, [anchorKey, marginPx, ref]);

  const shiftState = useObservedMeasurement<ViewportClampShift>({
    enabled: open,
    resetKey: `${anchorKey}:${marginPx}`,
    initialValue,
    observeWindowResize: true,
    measure,
    equals: sameClampShift,
  });

  return open && shiftState.anchorKey === anchorKey ? shiftState.shiftX : 0;
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  DEFAULT_SPLIT_RATIOS,
  adjustSplitRatios,
  readPersistedSplitRatios,
  readViewportWidth,
  writePersistedSplitRatios,
  type SplitRatiosMap,
} from "./state/workspaceLayout.ts";

export function useSplitPaneResize() {
  const [splitRatios, setSplitRatios] = useState<SplitRatiosMap>(readPersistedSplitRatios);
  const splitRatiosRef = useRef(splitRatios);
  const [draggingSplitterIndex, setDraggingSplitterIndex] = useState<number | null>(null);
  const splitGridRef = useRef<HTMLDivElement | null>(null);

  const changeSplitRatios = useCallback((next: SplitRatiosMap) => {
    splitRatiosRef.current = next;
    setSplitRatios(next);
  }, []);

  const updateSplitTuple = useCallback(
    (count: 2 | 3, leftIndex: number, deltaPx: number) => {
      const gridWidth = splitGridRef.current?.clientWidth || readViewportWidth();
      const previous = splitRatiosRef.current;
      const nextTuple = adjustSplitRatios(previous[count], leftIndex, deltaPx, gridWidth);
      changeSplitRatios(
        count === 2
          ? { ...previous, 2: [nextTuple[0]!, nextTuple[1]!] as const }
          : { ...previous, 3: [nextTuple[0]!, nextTuple[1]!, nextTuple[2]!] as const },
      );
    },
    [changeSplitRatios],
  );

  const nudgeSplitTuple = useCallback(
    (count: 2 | 3, leftIndex: number, deltaPx: number) => {
      updateSplitTuple(count, leftIndex, deltaPx);
      writePersistedSplitRatios(splitRatiosRef.current);
    },
    [updateSplitTuple],
  );

  const resetSplitTuple = useCallback(
    (count: 2 | 3) => {
      const previous = splitRatiosRef.current;
      changeSplitRatios(
        count === 2
          ? { ...previous, 2: DEFAULT_SPLIT_RATIOS[2] }
          : { ...previous, 3: DEFAULT_SPLIT_RATIOS[3] },
      );
      writePersistedSplitRatios(splitRatiosRef.current);
    },
    [changeSplitRatios],
  );

  const endSplitDragRef = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- ends a pane drag whose workspace unmounts before the pointer is released
  useEffect(() => () => endSplitDragRef.current?.(), []);

  const handleSplitterPointerDown = useCallback(
    (count: 2 | 3, leftIndex: number, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || endSplitDragRef.current !== null) return;
      event.preventDefault();
      const splitter = event.currentTarget;
      const { pointerId } = event;
      const ratiosAtStart = splitRatiosRef.current;
      let lastX = event.clientX;
      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const delta = moveEvent.clientX - lastX;
        if (delta === 0) return;
        lastX = moveEvent.clientX;
        updateSplitTuple(count, leftIndex, delta);
      };
      const endDrag = () => {
        endSplitDragRef.current = null;
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleRelease);
        window.removeEventListener("pointercancel", handleRelease);
        window.removeEventListener("lostpointercapture", handleRelease);
        window.removeEventListener("blur", endDrag);
        if (splitter.hasPointerCapture?.(pointerId)) splitter.releasePointerCapture(pointerId);
        setDraggingSplitterIndex(null);
        if (splitRatiosRef.current !== ratiosAtStart) {
          writePersistedSplitRatios(splitRatiosRef.current);
        }
      };
      const handleRelease = (releaseEvent: PointerEvent) => {
        if (releaseEvent.pointerId === pointerId) endDrag();
      };
      endSplitDragRef.current = endDrag;
      setDraggingSplitterIndex(leftIndex);
      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleRelease);
      window.addEventListener("pointercancel", handleRelease);
      window.addEventListener("lostpointercapture", handleRelease);
      window.addEventListener("blur", endDrag);
      // Capture keeps the drag alive while the pointer crosses a render iframe.
      splitter.setPointerCapture?.(pointerId);
    },
    [updateSplitTuple],
  );

  const handleSplitterKeyDown = useCallback(
    (count: 2 | 3, leftIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        nudgeSplitTuple(count, leftIndex, -24);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        nudgeSplitTuple(count, leftIndex, 24);
      } else if (event.key === "Home" || event.key === "Enter") {
        event.preventDefault();
        resetSplitTuple(count);
      }
    },
    [nudgeSplitTuple, resetSplitTuple],
  );

  return {
    splitRatios,
    draggingSplitterIndex,
    splitGridRef,
    handleSplitterPointerDown,
    handleSplitterKeyDown,
    resetSplitTuple,
  };
}

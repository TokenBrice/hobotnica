import { act, createElement, useRef } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { type DocumentRender, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import {
  useElementSize,
  useIsHalfTileViewport,
  useObservedMeasurement,
  useViewportWidth,
} from "./useElementSize.ts";

describe("useElementSize", () => {
  let view: DocumentRender;
  useCockpitTestRoot((mounted) => (view = mounted));

  let restoreObserver: (() => void) | null = null;

  afterEach(() => {
    restoreObserver?.();
    restoreObserver = null;
  });

  it("measures client dimensions on mount and updates on ResizeObserver notifications", () => {
    const ro = mockResizeObserver();
    restoreObserver = ro.restore;

    let width = 320;
    let height = 240;

    function Probe() {
      const ref = useRef<HTMLDivElement | null>(null);
      const size = useElementSize(ref);
      return createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
            ref.current = node;
            if (node !== null) {
              Object.defineProperty(node, "clientWidth", { configurable: true, get: () => width });
              Object.defineProperty(node, "clientHeight", {
                configurable: true,
                get: () => height,
              });
            }
          },
        },
        `${size.width}x${size.height}`,
      );
    }

    act(() => {
      view.root.render(createElement(Probe));
    });
    expect(view.container.textContent).toBe("320x240");

    width = 640;
    height = 480;
    act(() => {
      ro.resizeCallback?.();
    });
    expect(view.container.textContent).toBe("640x480");
  });

  it("supports rect measurement and viewport resize tracking", () => {
    const ro = mockResizeObserver();
    restoreObserver = ro.restore;

    let rectWidth = 500;
    let rectHeight = 120;

    function Probe() {
      const ref = useRef<HTMLDivElement | null>(null);
      const size = useElementSize(ref, { measurement: "rect", observeWindowResize: true });
      const viewport = useViewportWidth();
      const half = useIsHalfTileViewport();
      return createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
            ref.current = node;
            if (node !== null) {
              node.getBoundingClientRect = () =>
                ({
                  width: rectWidth,
                  height: rectHeight,
                  top: 0,
                  left: 0,
                  bottom: rectHeight,
                  right: rectWidth,
                  x: 0,
                  y: 0,
                  toJSON: () => ({}),
                }) as DOMRect;
            }
          },
        },
        `${size.width}x${size.height}|${viewport}|${half}`,
      );
    }

    const originalInnerWidth = window.innerWidth;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
      act(() => {
        view.root.render(createElement(Probe));
      });
      expect(view.container.textContent).toBe("500x120|1200|false");

      rectWidth = 780;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(view.container.textContent).toBe("780x120|900|true");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("re-measures arbitrary targets via useObservedMeasurement when resetKey changes", () => {
    let value = 10;

    function Probe({ resetKey }: { resetKey: string }) {
      const measured = useObservedMeasurement({
        enabled: true,
        resetKey,
        initialValue: 0,
        measure: () => value,
        equals: Object.is,
      });
      return createElement("span", null, String(measured));
    }

    act(() => {
      view.root.render(createElement(Probe, { resetKey: "a" }));
    });
    expect(view.container.textContent).toBe("10");

    value = 42;
    act(() => {
      view.root.render(createElement(Probe, { resetKey: "b" }));
    });
    expect(view.container.textContent).toBe("42");
  });
});

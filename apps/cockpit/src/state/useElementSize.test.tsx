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

  it("does not loop when useObservedMeasurement receives unmemoized inline initialValue and callbacks", () => {
    let renders = 0;
    let measuredCount = 3;

    function Probe({ resetKey, tick }: { resetKey: string; tick: number }) {
      renders += 1;
      const measured = useObservedMeasurement({
        enabled: true,
        resetKey,
        initialValue: { count: 0 },
        measure: () => ({ count: measuredCount }),
        equals: (left, right) => left.count === right.count,
      });
      return createElement("span", { "data-tick": tick }, String(measured.count));
    }

    act(() => {
      view.root.render(createElement(Probe, { resetKey: "k1", tick: 1 }));
    });
    expect(view.container.textContent).toBe("3");
    expect(renders).toBeLessThanOrEqual(3);
    const rendersAfterMount = renders;

    // Re-rendering with a fresh inline initialValue object literal must remain finite.
    act(() => {
      view.root.render(createElement(Probe, { resetKey: "k1", tick: 2 }));
    });
    expect(view.container.textContent).toBe("3");
    expect(renders).toBe(rendersAfterMount + 1);

    // Changing resetKey resets and re-measures cleanly.
    measuredCount = 9;
    act(() => {
      view.root.render(createElement(Probe, { resetKey: "k2", tick: 3 }));
    });
    expect(view.container.textContent).toBe("9");
    expect(renders).toBeLessThanOrEqual(rendersAfterMount + 4);
  });

  it("attaches ResizeObserver and measures when ref.current mounts after initial render", () => {
    const original = globalThis.ResizeObserver;
    const observed = new Set<Element>();
    let resizeCallback: (() => void) | null = null;
    class TrackingResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = () => callback([], this);
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    }
    globalThis.ResizeObserver = TrackingResizeObserver;
    restoreObserver = () => {
      globalThis.ResizeObserver = original;
    };

    let width = 320;
    let height = 240;

    function DelayedProbe({ show }: { show: boolean }) {
      const ref = useRef<HTMLDivElement | null>(null);
      const size = useElementSize(ref);
      return show
        ? createElement(
            "div",
            {
              ref: (node: HTMLDivElement | null) => {
                ref.current = node;
                if (node !== null) {
                  Object.defineProperty(node, "clientWidth", {
                    configurable: true,
                    get: () => width,
                  });
                  Object.defineProperty(node, "clientHeight", {
                    configurable: true,
                    get: () => height,
                  });
                }
              },
            },
            `${size.width}x${size.height}`,
          )
        : createElement("span", null, `hidden:${size.width}x${size.height}`);
    }

    // Initial render has ref.current === null.
    act(() => {
      view.root.render(createElement(DelayedProbe, { show: false }));
    });
    expect(view.container.textContent).toBe("hidden:0x0");
    expect(observed.size).toBe(0);

    // Mounting the target element later must attach ResizeObserver and measure immediately.
    act(() => {
      view.root.render(createElement(DelayedProbe, { show: true }));
    });
    expect(view.container.textContent).toBe("320x240");
    expect(observed.size).toBe(1);

    width = 640;
    height = 480;
    act(() => {
      resizeCallback?.();
    });
    expect(view.container.textContent).toBe("640x480");

    // Unmounting the target element disconnects the observer cleanly.
    act(() => {
      view.root.render(createElement(DelayedProbe, { show: false }));
    });
    expect(observed.size).toBe(0);
  });
});

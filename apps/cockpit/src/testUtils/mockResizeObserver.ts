import { act } from "react";
import { vi } from "vite-plus/test";

export function mockResizeObserver() {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  let resizeCallback: ((target?: Element) => void) | null = null;

  class MockResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      resizeCallback = (target) =>
        callback(target ? [{ target } as ResizeObserverEntry] : [], this);
    }
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }

  vi.stubGlobal("ResizeObserver", MockResizeObserver);

  return {
    get resizeCallback() {
      return resizeCallback;
    },
    trigger(target?: Element) {
      act(() => {
        resizeCallback?.(target);
      });
    },
    restore() {
      if (originalDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      } else {
        Object.defineProperty(globalThis, "ResizeObserver", originalDescriptor);
      }
    },
  };
}

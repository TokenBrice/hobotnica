import { vi } from "vite-plus/test";

export function mockResizeObserver() {
  const original = globalThis.ResizeObserver;
  let resizeCallback: (() => void) | null = null;

  class MockResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      resizeCallback = () => callback([], this);
    }
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }

  globalThis.ResizeObserver = MockResizeObserver;

  return {
    get resizeCallback() {
      return resizeCallback;
    },
    restore() {
      globalThis.ResizeObserver = original;
    },
  };
}

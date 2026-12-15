import { afterAll, expect, vi } from "vite-plus/test";
import { setLanguage } from "./i18n/index.ts";
import { getElapsedTimerListenerCountForTest } from "./state/elapsedTimer.ts";
import { getSharedClockListenerCountForTest } from "./state/sharedClock.ts";
import {
  resetCockpitSingletonStateForTest,
  resetDocumentFocusForTest,
} from "./testUtils/testResetHooks.ts";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.navigator,
  "clipboard",
);
const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollIntoView",
);
const originalResizeObserverDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "ResizeObserver",
);
const cssObject = typeof globalThis.CSS === "undefined" ? undefined : globalThis.CSS;
const originalCssSupportsDescriptor =
  cssObject === undefined ? undefined : Object.getOwnPropertyDescriptor(cssObject, "supports");

function restoreOwnProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(target, key);
  } else {
    Object.defineProperty(target, key, descriptor);
  }
}

async function resetCockpitSharedTestState(): Promise<void> {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreOwnProperty(globalThis.navigator, "clipboard", originalClipboardDescriptor);
  restoreOwnProperty(Element.prototype, "scrollIntoView", originalScrollIntoViewDescriptor);
  restoreOwnProperty(globalThis, "ResizeObserver", originalResizeObserverDescriptor);
  if (typeof globalThis.CSS !== "undefined") {
    restoreOwnProperty(globalThis.CSS, "supports", originalCssSupportsDescriptor);
  }
  resetCockpitSingletonStateForTest();
  resetDocumentFocusForTest();
  await setLanguage("en");
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(window, "innerWidth", {
    value: 1024,
    configurable: true,
    writable: true,
  });
  delete (document as unknown as Record<string, unknown>).visibilityState;
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("lang");
  for (const key of Object.keys(document.documentElement.dataset)) {
    delete document.documentElement.dataset[key];
  }
  document.body.replaceChildren();
}

// The shared project reuses one jsdom per worker, so each file hands the next one a clean slate.
afterAll(async () => {
  let cleanupError: unknown;
  try {
    expect(vi.isFakeTimers(), "cockpit-shared test leaked fake timers into afterAll").toBe(false);
    expect(
      getSharedClockListenerCountForTest(),
      "cockpit-shared test leaked sharedClock listeners into afterAll",
    ).toBe(0);
    expect(
      getElapsedTimerListenerCountForTest(),
      "cockpit-shared test leaked elapsedTimer listeners into afterAll",
    ).toBe(0);
  } finally {
    try {
      await resetCockpitSharedTestState();
    } catch (error) {
      cleanupError = error;
    }
  }
  if (cleanupError !== undefined) throw cleanupError;
});

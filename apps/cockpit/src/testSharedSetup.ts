import { afterAll, vi } from "vite-plus/test";
import { setLanguage } from "./i18n/index.ts";
import { assertCockpitSharedStateCleanForTest } from "./testUtils/cockpitLeakGuard.ts";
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
const originalInnerWidthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
const originalInnerHeightDescriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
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
  restoreOwnProperty(window, "innerWidth", originalInnerWidthDescriptor);
  restoreOwnProperty(window, "innerHeight", originalInnerHeightDescriptor);
  restoreOwnProperty(window, "matchMedia", originalMatchMediaDescriptor);
  if (typeof globalThis.CSS !== "undefined") {
    restoreOwnProperty(globalThis.CSS, "supports", originalCssSupportsDescriptor);
  }
  resetCockpitSingletonStateForTest();
  resetDocumentFocusForTest();
  await setLanguage("en");
  localStorage.clear();
  sessionStorage.clear();
  if (window.innerWidth !== 1024) {
    Object.defineProperty(window, "innerWidth", {
      value: 1024,
      configurable: true,
      writable: true,
    });
  }
  Reflect.deleteProperty(document, "visibilityState");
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
    assertCockpitSharedStateCleanForTest();
  } finally {
    try {
      await resetCockpitSharedTestState();
    } catch (error) {
      cleanupError = error;
    }
  }
  if (cleanupError !== undefined) throw cleanupError;
});

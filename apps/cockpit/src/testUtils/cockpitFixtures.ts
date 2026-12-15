import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { assertCockpitListenersCleanForTest } from "./cockpitLeakGuard.ts";
import { resetCockpitSingletonStateForTest, resetDocumentFocusForTest } from "./testResetHooks.ts";

export * from "./cockpitDataFixtures.ts";

export interface DocumentRender {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly unmount: () => void;
}

/** Mounts a React root on a fresh container in `document.body`; `unmount` tears both down. */
function renderIntoDocument(): DocumentRender {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    root,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

export interface CockpitTestRootOptions {
  /** Window width set before each test. */
  readonly windowWidth?: number;
  /** Hide ClaudeVille portraits and reset their cache around each test. */
  readonly hidePortraits?: boolean;
  /** Put `window.innerWidth` back to 1024 after each test. */
  readonly restoreWindowWidth?: boolean;
  /** The root to unmount when a test remounts its own; defaults to the mounted one. */
  readonly currentRoot?: () => Root;
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  globalThis.navigator,
  "clipboard",
);
const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollIntoView",
);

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

/**
 * Mounts a fresh root before each test and resets the cockpit store, local storage, timers and
 * mocks around it. Register this before suite hooks so setup precedes fake timers and cleanup
 * runs after suite teardown.
 */
export function useCockpitTestRoot(
  assign: (view: DocumentRender) => void,
  options: CockpitTestRootOptions = {},
): void {
  const originalStoreState = useCockpitStore.getState();
  let view: DocumentRender | undefined;
  beforeEach(() => {
    if (options.windowWidth !== undefined) setWindowWidth(options.windowWidth);
    if (options.hidePortraits === true) resetClaudeVillePortraitCacheForTest();
    view = renderIntoDocument();
    assign(view);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    if (options.hidePortraits === true)
      useCockpitStore.getState().setShowClaudeVillePortraits(false);
    localStorage.clear();
  });
  afterEach(() => {
    try {
      if (view !== undefined) {
        const root = options.currentRoot?.() ?? view.root;
        act(() => root.unmount());
        view.container.remove();
      }
      assertCockpitListenersCleanForTest("after unmount");
    } finally {
      if (options.restoreWindowWidth === true) {
        Object.defineProperty(window, "innerWidth", {
          value: 1024,
          configurable: true,
          writable: true,
        });
      }
      if (options.hidePortraits === true) resetClaudeVillePortraitCacheForTest();
      resetCockpitSingletonStateForTest();
      resetDocumentFocusForTest();
      useCockpitStore.setState(originalStoreState, true);
      useCockpitStore.getState().reset();
      useCockpitStore.setState(originalStoreState, true);
      vi.useRealTimers();
      vi.restoreAllMocks();
      localStorage.clear();
      sessionStorage.clear();
      restoreOwnProperty(globalThis.navigator, "clipboard", originalClipboardDescriptor);
      restoreOwnProperty(Element.prototype, "scrollIntoView", originalScrollIntoViewDescriptor);
      document.documentElement.removeAttribute("style");
      document.documentElement.removeAttribute("lang");
      for (const key of Object.keys(document.documentElement.dataset)) {
        delete document.documentElement.dataset[key];
      }
    }
  });
}

export function setWindowWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

/** Sets an input or textarea value through the native setter so React sees the input event. */
export function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

export function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((button) =>
    (button.textContent ?? "").trim().includes(text),
  );
}

export async function flushMarkdownRender(): Promise<void> {
  await act(async () => {
    await loadWordsMarkdown();
    await Promise.resolve();
    await Promise.resolve();
  });
}

export async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

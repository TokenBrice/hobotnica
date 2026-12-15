import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

describe("Composer isolated fallback sizing", () => {
  let root: Root;

  useCockpitTestRoot((view) => {
    root = view.root;
  });

  it("re-measures Composer fallback textarea height on ResizeObserver width changes", async () => {
    // Composer fallback path observes textarea ResizeObserver width changes and re-measures scrollHeight when field-sizing: content is unsupported.
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalCssSupports = globalThis.CSS?.supports;
    let observerCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnectSpy();
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    });
    if (globalThis.CSS) {
      globalThis.CSS.supports = () => false;
    }
    vi.resetModules();
    try {
      const [{ Composer: FallbackComposer }, { useCockpitStore: isolatedStore }] =
        await Promise.all([import("./Composer.tsx"), import("../state/cockpitStore.ts")]);
      const textareaRef = createRef<HTMLTextAreaElement>();
      isolatedStore.setState({
        draftsByThreadId: {
          "thread-resize": { text: "Line one\nLine two", attachments: [], updatedAtMs: 1 },
        },
      });
      act(() => {
        root.render(
          <FallbackComposer
            draftKey="thread-resize"
            threadId="thread-resize"
            providers={[]}
            modelSelection={null}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
          />,
        );
      });
      const textarea = textareaRef.current!;
      let width = 400;
      let scrollHeight = 64;
      Object.defineProperty(textarea, "clientWidth", {
        configurable: true,
        get: () => width,
      });
      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        get: () => scrollHeight,
      });

      width = 280;
      scrollHeight = 112;
      act(() => {
        observerCallback?.([], {} as ResizeObserver);
      });
      expect(textarea.style.height).toBe("112px");

      act(() => {
        root.render(<div />);
      });
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (globalThis.CSS && originalCssSupports) {
        globalThis.CSS.supports = originalCssSupports;
      }
      Object.defineProperty(globalThis, "ResizeObserver", {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
      vi.resetModules();
    }
  });
});

import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { useCopyFeedback, useTimedFeedback } from "./useTimedFeedback.ts";

function CopyButton({ text }: { readonly text: string }) {
  const { copied, copy } = useCopyFeedback();
  return <button onClick={() => copy(text)}>{copied ? "Copied" : text}</button>;
}

describe("useCopyFeedback", () => {
  let root: Root;
  let container: HTMLDivElement;
  useCockpitTestRoot((view) => ({ root, container } = view));

  it("restarts only the successful button's timer and ignores failed and late writes", async () => {
    vi.useFakeTimers();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const pending = Promise.withResolvers<void>();
    const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    try {
      act(() => {
        root.render(
          <>
            <CopyButton text="Input" />
            <CopyButton text="Output" />
          </>,
        );
      });
      const [input, output] = container.querySelectorAll("button");
      const click = async (button: HTMLButtonElement) => {
        await act(async () => button.click());
      };

      await click(input!);
      expect(input?.textContent).toBe("Copied");
      expect(output?.textContent).toBe("Output");

      writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
      await click(output!);
      expect(output?.textContent).toBe("Output");
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      await click(input!);
      await click(output!);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(input?.textContent).toBe("Copied");
      expect(output?.textContent).toBe("Copied");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(input?.textContent).toBe("Input");
      expect(output?.textContent).toBe("Output");

      await click(input!);
      writeText.mockReturnValueOnce(pending.promise);
      await click(output!);
      act(() => root.render(null));
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => {
        pending.resolve();
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("clears expired feedback when remounted from Activity hidden to visible", () => {
    vi.useFakeTimers();
    function FeedbackProbe() {
      const { feedback, showFeedback } = useTimedFeedback<string>(1_000);
      return (
        <button type="button" onClick={() => showFeedback("Copied")}>
          {feedback ?? "Idle"}
        </button>
      );
    }
    const renderMode = (mode: "visible" | "hidden") => {
      act(() => {
        root.render(
          <Activity mode={mode}>
            <FeedbackProbe />
          </Activity>,
        );
      });
    };

    renderMode("visible");
    act(() => {
      container.querySelector("button")!.click();
    });
    expect(container.querySelector("button")?.textContent).toBe("Copied");

    // Hide under Activity while timer is running, advance past expiry, then show again.
    renderMode("hidden");
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    renderMode("visible");
    expect(container.querySelector("button")?.textContent).toBe("Idle");
  });

  it("ImageLightbox attaches zero window keydown listeners when images is empty", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    try {
      act(() => {
        root.render(<ImageLightbox images={[]} initialIndex={0} onClose={vi.fn()} />);
      });
      expect(addSpy.mock.calls.filter(([type]) => type === "keydown")).toHaveLength(0);
    } finally {
      addSpy.mockRestore();
    }
  });
});

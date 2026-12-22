import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { setLanguage } from "../i18n/index.ts";
import { getElapsedTimerListenerCountForTest } from "../state/elapsedTimer.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { T0_MS, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

describe("ElapsedTimer", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
    currentRoot: () => root,
  });

  it("ElapsedTimer updates DOM textContent on 1s ticks with 0 extra React renders and cleans up on completion/unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    act(() => {
      root.render(
        <Profiler id="elapsed-timer-test" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} />
        </Profiler>,
      );
    });

    const span = container.querySelector("span");
    expect(span).not.toBeNull();
    expect(span?.className).toContain("tabular-nums");
    expect(span?.textContent).toBe("0s");
    expect(renderCount).toBe(1);
    expect(getElapsedTimerListenerCountForTest()).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("1s");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("2s");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span?.textContent).toBe("3s");
    expect(renderCount).toBe(1);

    // Completing the timer deregisters it immediately and freezes the final duration.
    act(() => {
      root.render(
        <Profiler id="elapsed-timer-test" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={T0_MS + 65_000} />
        </Profiler>,
      );
    });
    expect(span?.textContent).toBe("1m 05s");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);

    // Re-mounting active then unmounting must also deregister cleanly.
    act(() => {
      root.render(<ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} />);
    });
    expect(getElapsedTimerListenerCountForTest()).toBe(1);

    act(() => {
      root.unmount();
    });
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
    root = createRoot(container);
  });

  it("switches units in place without adding clocks or changing the underlying timestamps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 64_000);
    act(() => root.render(<ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} />));
    expect(container.textContent).toBe("1m 04s");
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(container.textContent).toBe("1 мин 04 с");
      expect(getElapsedTimerListenerCountForTest()).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(container.textContent).toBe("1 мин 05 с");
    } finally {
      await act(async () => setLanguage("en"));
    }
    expect(container.textContent).toBe("1m 05s");
  });

  it("ElapsedTimer quiet format stays empty under 90s, surfaces quiet stall tag at 90s with 0 extra renders, and clears on completion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    act(() => {
      root.render(
        <Profiler id="quiet-timer" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={null} format="quiet" />
        </Profiler>,
      );
    });

    const span = container.querySelector("span")!;
    expect(span.className).toContain("empty:hidden");
    expect(span.textContent).toBe("");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(89_000);
    expect(span.textContent).toBe("");
    expect(renderCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(span.textContent).toBe("quiet 1m");
    expect(renderCount).toBe(1);

    act(() => {
      root.render(
        <Profiler id="quiet-timer" onRender={onRender}>
          <ElapsedTimer startedAtMs={T0_MS} completedAtMs={T0_MS + 100_000} format="quiet" />
        </Profiler>,
      );
    });
    expect(span.textContent).toBe("");
    expect(getElapsedTimerListenerCountForTest()).toBe(0);
  });
});

import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type DocumentRender, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { useSharedClock } from "./sharedClock.ts";

const FIXED_NOW_MS = 1_760_000_000_000;

describe("sharedClock", () => {
  let view: DocumentRender;
  useCockpitTestRoot((mounted) => (view = mounted));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps getSnapshot strictly pure across re-renders when Date.now advances without a tick", () => {
    const snapshots: number[] = [];

    function Probe({ enabled, version }: { enabled: boolean; version: number }) {
      const now = useSharedClock(enabled, 1_000);
      snapshots.push(now);
      return createElement("output", { "data-version": version }, String(now));
    }

    // Disabled clock never drifts during render even if system time jumps forward.
    act(() => {
      view.root.render(createElement(Probe, { enabled: false, version: 1 }));
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS));

    vi.setSystemTime(FIXED_NOW_MS + 10_000);
    act(() => {
      view.root.render(createElement(Probe, { enabled: false, version: 2 }));
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS));
    expect(snapshots).toEqual([FIXED_NOW_MS, FIXED_NOW_MS]);

    // Enabling subscribes and advances inside subscribe, not inside getSnapshot.
    act(() => {
      view.root.render(createElement(Probe, { enabled: true, version: 3 }));
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS + 10_000));

    // Jumping system time without firing the shared interval must not mutate snapshot on re-render.
    vi.setSystemTime(FIXED_NOW_MS + 25_000);
    act(() => {
      view.root.render(createElement(Probe, { enabled: true, version: 4 }));
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS + 10_000));

    // Firing the shared interval tick updates the snapshot cleanly.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS + 26_000));
  });

  it("clamps non-positive and non-finite granularityMs safely without render loops", () => {
    for (const granularityMs of [0, -100, Number.NaN, 0.25]) {
      let renders = 0;

      function Probe() {
        renders += 1;
        const now = useSharedClock(true, granularityMs);
        return createElement("output", null, String(now));
      }

      act(() => {
        view.root.render(createElement(Probe));
      });
      expect(renders).toBeLessThanOrEqual(2);
      const initialRenders = renders;

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(renders).toBe(initialRenders + 1);

      act(() => {
        view.root.render(null);
      });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the shared tick automatically once stopAtMs is reached", () => {
    function Probe({ stopAtMs }: { stopAtMs: number }) {
      const now = useSharedClock(true, 1_000, stopAtMs);
      return createElement("output", null, String(now));
    }

    act(() => {
      view.root.render(createElement(Probe, { stopAtMs: FIXED_NOW_MS + 2_000 }));
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(view.container.textContent).toBe(String(FIXED_NOW_MS + 2_000));
    expect(vi.getTimerCount()).toBe(0);
  });
});
